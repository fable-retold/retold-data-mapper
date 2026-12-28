/**
 * Retold Data Mapper — CloneStream sync Suite
 *
 * Keyset paging, the change token and catch-up pass, the sweep, undeleting a
 * key that comes back, and replaying a transient failure. The source is an
 * in-memory table that evaluates the meadow filters the stream sends and can
 * change between batches, the way a live source does; the target upserts by
 * GUID behind a unique index and deletes softly, the way the lake does.
 */
const libAssert = require('assert');
const libPict = require('pict');
const libBeaconProvider = require('../source/services/DataMapper-BeaconProvider.js');
const libConnectionBridge = require('../source/services/DataMapper-ConnectionBridge.js');
const libSyncPaging = require('../source/services/DataMapper-SyncPaging.js');

const GUID_KEY = { Columns: [ 'Shelf', 'Slot' ], Prefix: 'BK_' };
const STAMP = { Column: 'LastRunStamp' };

/**
 * Twelve books on three shelves; Version is the change column.
 *
 * @return {Array<object>} fresh source rows
 */
function makeShelves()
{
	let tmpRows = [];
	let tmpVersion = 100;
	for (const tmpShelf of [ 'A  ', 'B  ', 'C/1' ])
	{
		for (let tmpSlot = 1; tmpSlot <= 4; tmpSlot++)
		{
			tmpRows.push({ Shelf: tmpShelf, Slot: tmpSlot, Title: `Book ${tmpShelf.trim()}${tmpSlot}`, Version: tmpVersion++ });
		}
	}
	return tmpRows;
}

/**
 * Evaluate a meadow filter string against one row.
 *
 * @param {string} pFilter - the decoded-on-demand filter string
 * @param {object} pRow - the row
 * @return {boolean} true when the row passes
 */
function matchesFilter(pFilter, pRow)
{
	let tmpTerms = pFilter.split('~');
	let tmpStanzas = [];
	for (let i = 0; i + 3 < tmpTerms.length; i += 4)
	{
		tmpStanzas.push({ Instruction: tmpTerms[i], Field: tmpTerms[i + 1], Operator: tmpTerms[i + 2], Value: decodeURIComponent(tmpTerms[i + 3]) });
	}
	let tmpIndex = 0;
	let fCompare = (pStanza) =>
	{
		let tmpLeft = pRow[pStanza.Field];
		let tmpRight = (typeof tmpLeft === 'number') ? Number(pStanza.Value) : pStanza.Value;
		switch (pStanza.Operator)
		{
			case 'EQ': return tmpLeft === tmpRight;
			case 'NE': return (tmpLeft !== null) && (tmpLeft !== undefined) && (tmpLeft !== tmpRight);
			case 'GT': return tmpLeft > tmpRight;
			case 'GE': return tmpLeft >= tmpRight;
			case 'LT': return tmpLeft < tmpRight;
			case 'IN': return (tmpLeft === null) || (tmpLeft === undefined);
			default: throw new Error(`unsupported operator ${pStanza.Operator}`);
		}
	};
	let fGroup = () =>
	{
		// OR of AND-chains, as SQL binds AND tighter than OR.
		let tmpOr = false;
		let tmpAnd = null;
		while (tmpIndex < tmpStanzas.length)
		{
			let tmpStanza = tmpStanzas[tmpIndex++];
			if (tmpStanza.Instruction === 'FSF')
			{
				continue;
			}
			if (tmpStanza.Instruction === 'FCP')
			{
				break;
			}
			let tmpConnector = ((tmpStanza.Instruction === 'FBVOR') || (tmpStanza.Instruction === 'FOPOR')) ? 'OR' : 'AND';
			let tmpValue = ((tmpStanza.Instruction === 'FOP') || (tmpStanza.Instruction === 'FOPOR')) ? fGroup() : fCompare(tmpStanza);
			if (tmpAnd === null)
			{
				tmpAnd = tmpValue;
			}
			else if (tmpConnector === 'AND')
			{
				tmpAnd = tmpAnd && tmpValue;
			}
			else
			{
				tmpOr = tmpOr || tmpAnd;
				tmpAnd = tmpValue;
			}
		}
		return tmpOr || (tmpAnd === null ? true : tmpAnd);
	};
	return fGroup();
}

/**
 * The sort columns of a filter string, in order.
 *
 * @param {string} pFilter - the filter string
 * @return {Array<string>} the FSF columns
 */
function sortColumns(pFilter)
{
	let tmpTerms = pFilter.split('~');
	let tmpColumns = [];
	for (let i = 0; i + 3 < tmpTerms.length; i += 4)
	{
		if (tmpTerms[i] === 'FSF')
		{
			tmpColumns.push(tmpTerms[i + 1]);
		}
	}
	return tmpColumns;
}

/**
 * @typedef {object} SyncRunOptions
 * @property {Array<object>} [Source] - the live source rows (mutated by OnRead)
 * @property {Array<object>} [Target] - target rows present before the run, keyed by GUIDBookMirror
 * @property {number} [BatchSize] - rows per read
 * @property {string} [SortField] - the SortField setting
 * @property {string} [ChangedSince] - the trigger's ChangedSince
 * @property {string} [FilterExpression] - the stage's source filter
 * @property {function} [OnRead] - (pReadNumber, pSource) called before each source read is answered
 * @property {function} [ReadAs] - (pRow) the row as the source returns it, when that differs from what it stores
 * @property {function} [FailDispatch] - (pWorkItem, pCallNumber) → { Error } | { Status } | null to inject a failure
 * @property {string} [WorkItemHash] - this run's identity
 */

/**
 * Drive one CloneStream run against the in-memory source and target.
 *
 * @param {object} pOperationConfiguration - the bundled OperationConfiguration
 * @param {SyncRunOptions} [pOptions] - source, target and failures
 * @return {Promise<{ error: Error|null, result: object, target: Array<object>, sourceReads: Array<string>, dispatches: number }>}
 */
function runSync(pOperationConfiguration, pOptions)
{
	let tmpOptions = pOptions || {};
	let tmpSource = tmpOptions.Source || makeShelves();
	let tmpBatchSize = tmpOptions.BatchSize || 3;
	return new Promise((fResolve) =>
	{
		let tmpHandlers = {};
		let tmpFable = new libPict({ Product: 'CloneStreamSyncTest', LogStreams: [ { streamtype: 'console', level: 'fatal' } ] });
		tmpFable.serviceManager.addServiceType('DataMapperBeaconProvider', libBeaconProvider);
		let tmpProvider = tmpFable.serviceManager.instantiateServiceProvider('DataMapperBeaconProvider');
		tmpProvider.registerCapabilities(
			{
				registerCapability: function (pSpec)
				{
					for (const tmpKey of Object.keys(pSpec.actions || {}))
					{
						tmpHandlers[pSpec.Capability + ':' + tmpKey] = pSpec.actions[tmpKey];
					}
				}
			});

		let tmpTarget = [];
		let tmpNextID = 1;
		for (const tmpRow of (tmpOptions.Target || []))
		{
			tmpTarget.push(Object.assign({ IDBookMirror: tmpNextID++, Deleted: 0 }, tmpRow));
		}
		let tmpCapture = { sourceReads: [], dispatches: 0 };
		let tmpReadNumber = 0;
		let fReply = (fCallback, pStatus, pBody, pHeaders) => setImmediate(() => fCallback(null, { Outputs: { Status: pStatus, Body: JSON.stringify(pBody), Headers: pHeaders || {} } }));

		tmpProvider._Client = {};
		tmpProvider._dispatch = (pWorkItem, fCallback) =>
		{
			tmpCapture.dispatches++;
			let tmpFailure = tmpOptions.FailDispatch ? tmpOptions.FailDispatch(pWorkItem, tmpCapture.dispatches) : null;
			if (tmpFailure && tmpFailure.Error)
			{
				return setImmediate(() => fCallback(new Error(tmpFailure.Error)));
			}
			if (tmpFailure && tmpFailure.Status)
			{
				return fReply(fCallback, tmpFailure.Status, { Error: 'injected' });
			}
			if (pWorkItem.Capability === 'DataBeaconAccess')
			{
				if (pWorkItem.Action === 'ListConnections')
				{
					return setImmediate(() => fCallback(null, { Outputs: { Connections: [ { IDBeaconConnection: 7, Name: 'Src Conn' } ] } }));
				}
				let tmpColumn = pWorkItem.Settings.AggregateSpec.Aggregates[0].Source;
				let tmpMax = tmpSource.reduce((pMax, pRow) => ((pMax === null) || (pRow[tmpColumn] > pMax)) ? pRow[tmpColumn] : pMax, null);
				return setImmediate(() => fCallback(null, { Outputs: { Rows: [ { ChangeToken: tmpMax } ] } }));
			}
			const tmpSettings = pWorkItem.Settings || {};
			const tmpPath = tmpSettings.Path || '';
			const tmpFilterMatch = tmpPath.match(/\/FilteredTo\/([^/]*)/);
			const tmpFilter = tmpFilterMatch ? tmpFilterMatch[1] : '';
			if (tmpPath.indexOf('/1.0/src-conn/') === 0)
			{
				tmpReadNumber++;
				if (tmpOptions.OnRead)
				{
					tmpOptions.OnRead(tmpReadNumber, tmpSource);
				}
				tmpCapture.sourceReads.push(decodeURIComponent(tmpFilter));
				let tmpParts = tmpPath.split('/');
				let tmpBegin = parseInt(tmpParts[tmpParts.length - 2], 10);
				let tmpCap = parseInt(tmpParts[tmpParts.length - 1], 10);
				let tmpColumns = sortColumns(tmpFilter);
				let tmpRows = tmpSource.filter((pRow) => matchesFilter(tmpFilter, pRow)).sort((pLeft, pRight) =>
				{
					for (const tmpColumn of tmpColumns)
					{
						if (pLeft[tmpColumn] < pRight[tmpColumn])
						{
							return -1;
						}
						if (pLeft[tmpColumn] > pRight[tmpColumn])
						{
							return 1;
						}
					}
					return 0;
				});
				return fReply(fCallback, 200, tmpRows.slice(tmpBegin, tmpBegin + tmpCap).map((pRow) => (tmpOptions.ReadAs ? tmpOptions.ReadAs(pRow) : Object.assign({}, pRow))));
			}
			let tmpLive = tmpTarget.filter((pRow) => !pRow.Deleted);
			if ((tmpSettings.Method === 'GET') && (tmpPath.indexOf('/Count/') > -1))
			{
				return fReply(fCallback, 200, { Count: tmpLive.filter((pRow) => matchesFilter(tmpFilter, pRow)).length });
			}
			if ((tmpSettings.Method === 'GET') && (tmpPath.indexOf('/Undelete/') > -1))
			{
				let tmpRow = tmpTarget.find((pRow) => pRow.IDBookMirror === parseInt(tmpPath.split('/').pop(), 10));
				tmpRow.Deleted = 0;
				return fReply(fCallback, 200, tmpRow);
			}
			if (tmpSettings.Method === 'GET')
			{
				let tmpPool = (tmpFilter.indexOf('FBV~Deleted~EQ~1') > -1) ? tmpTarget.filter((pRow) => pRow.Deleted) : tmpLive;
				let tmpParts = tmpPath.split('/');
				let tmpCap = parseInt(tmpParts[tmpParts.length - 1], 10);
				return fReply(fCallback, 200, tmpPool.filter((pRow) => matchesFilter(tmpFilter.replace('~FBV~Deleted~EQ~1', ''), pRow)).slice(0, tmpCap));
			}
			if (tmpSettings.Method === 'DELETE')
			{
				let tmpRow = tmpTarget.find((pRow) => pRow.IDBookMirror === parseInt(tmpPath.split('/').pop(), 10));
				tmpRow.Deleted = 1;
				return fReply(fCallback, 200, { Count: 1 });
			}
			let tmpBody = JSON.parse(tmpSettings.Body);
			let tmpSucceeded = 0;
			let tmpErrors = [];
			for (const tmpRecord of tmpBody)
			{
				let tmpExisting = tmpTarget.find((pRow) => !pRow.Deleted && (pRow.GUIDBookMirror === tmpRecord.GUIDBookMirror));
				if (tmpExisting)
				{
					Object.assign(tmpExisting, tmpRecord);
					tmpSucceeded++;
				}
				else if (tmpTarget.find((pRow) => pRow.GUIDBookMirror === tmpRecord.GUIDBookMirror))
				{
					tmpErrors.push({ Record: tmpRecord, Operation: 'Create', Error: 'duplicate key value violates unique constraint "AK_M_GUIDBookMirror"' });
				}
				else
				{
					tmpTarget.push(Object.assign({ IDBookMirror: tmpNextID++, Deleted: 0 }, tmpRecord));
					tmpSucceeded++;
				}
			}
			return fReply(fCallback, 200, { Errors: tmpErrors }, { 'x-meadow-upsert-succeeded': String(tmpSucceeded), 'x-meadow-upsert-errored': String(tmpErrors.length) });
		};

		let tmpWorkItem =
		{
			WorkItemHash: tmpOptions.WorkItemHash || 'wi-0002',
			Settings:
			{
				SourceBeaconName: 'src', SourceConnectionHash: 'src-conn', SourceEntity: 'Book',
				TargetBeaconName: 'tgt', TargetConnectionHash: 'tgt-conn', TargetEntity: 'BookMirror',
				GUIDName: 'GUIDBookMirror', BatchSize: tmpBatchSize,
				SortField: (tmpOptions.SortField !== undefined) ? tmpOptions.SortField : 'Shelf,Slot',
				ChangedSince: tmpOptions.ChangedSince,
				FilterExpression: tmpOptions.FilterExpression,
				OperationConfiguration: JSON.stringify(Object.assign({ RetryDelayMs: 0 }, pOperationConfiguration))
			}
		};
		tmpHandlers['DataMapperRecords:CloneStream'].Handler(tmpWorkItem, {},
			(pError, pResult) =>
			{
				fResolve(Object.assign({ error: pError || null, result: pResult || {}, target: tmpTarget }, tmpCapture));
			},
			() => {});
	});
}

/**
 * The live target rows, as "Shelf|Slot=Title" strings in key order.
 *
 * @param {Array<object>} pTarget - the target rows
 * @return {Array<string>} one string per live row
 */
function liveRows(pTarget)
{
	return pTarget.filter((pRow) => !pRow.Deleted).map((pRow) => `${pRow.Shelf}|${pRow.Slot}=${pRow.Title}`).sort();
}

/**
 * The source rows in the same form.
 *
 * @param {Array<object>} pSource - the source rows
 * @return {Array<string>} one string per row
 */
function sourceRows(pSource)
{
	return pSource.map((pRow) => `${pRow.Shelf}|${pRow.Slot}=${pRow.Title}`).sort();
}

const SYNC = { GUIDKey: GUID_KEY, RunStamp: STAMP, Paging: 'Keyset', ChangeColumn: 'Version', Sweep: true, ReviveDeleted: true };

suite
(
	'DataMapper CloneStream sync',
	function ()
	{
		suite
		(
			'Filter helpers',
			function ()
			{
				test('a one-column key seeks past its value', function ()
				{
					libAssert.strictEqual(libSyncPaging.buildKeysetFilter([ 'Slot' ], { Slot: 4 }), 'FBV~Slot~GT~4');
				});
				test('a three-column key expands into nested groups led by a seekable bound', function ()
				{
					libAssert.strictEqual(libSyncPaging.buildKeysetFilter([ 'A', 'B', 'C' ], { A: 'x', B: 2, C: 'z' }),
						'FBV~A~GE~x~FOP~0~(~0~FBV~A~GT~x~FOPOR~0~(~0~FBV~A~EQ~x~FOP~0~(~0~FBV~B~GT~2~FOPOR~0~(~0~FBV~B~EQ~2~FOP~0~(~0~FBV~C~GT~z~FCP~0~)~0~FCP~0~)~0~FCP~0~)~0~FCP~0~)~0~FCP~0~)~0');
				});
				test('values are URL-encoded and keep their padding', function ()
				{
					libAssert.strictEqual(libSyncPaging.buildKeysetFilter([ 'Shelf' ], { Shelf: 'C/1 ' }), 'FBV~Shelf~GT~C%2F1%20');
				});
				test('a key value with "~" or none at all is refused', function ()
				{
					libAssert.throws(() => libSyncPaging.buildKeysetFilter([ 'Shelf' ], { Shelf: 'a~b' }), /cannot carry/);
					libAssert.throws(() => libSyncPaging.buildKeysetFilter([ 'Shelf', 'Slot' ], { Shelf: 'A' }), /needs a value in Slot/);
				});
				test('the keyset filter selects exactly the rows after the last key', function ()
				{
					let tmpRows = makeShelves();
					let tmpFilter = libSyncPaging.buildKeysetFilter([ 'Shelf', 'Slot' ], { Shelf: 'B  ', Slot: 2 });
					libAssert.deepStrictEqual(tmpRows.filter((pRow) => matchesFilter(tmpFilter, pRow)).map((pRow) => pRow.Title),
						[ 'Book B3', 'Book B4', 'Book C/11', 'Book C/12', 'Book C/13', 'Book C/14' ]);
				});
				test('the unstamped filter also takes rows with no stamp', function ()
				{
					let tmpFilter = libSyncPaging.buildUnstampedFilter('LastRunStamp', 'wi-9');
					libAssert.deepStrictEqual([ { LastRunStamp: 'wi-9' }, { LastRunStamp: 'wi-1' }, { LastRunStamp: null } ].map((pRow) => matchesFilter(tmpFilter, pRow)), [ false, true, true ]);
				});
				test('the sync options are checked', function ()
				{
					libAssert.strictEqual(libSyncPaging.validateSyncConfig(SYNC, 'Shelf,Slot'), null);
					libAssert.match(libSyncPaging.validateSyncConfig({ Paging: 'Seek' }, 'Shelf').message, /Paging must be/);
					libAssert.match(libSyncPaging.validateSyncConfig({ Paging: 'Keyset' }, '').message, /needs SortField/);
					libAssert.match(libSyncPaging.validateSyncConfig({ Sweep: true, RunStamp: STAMP }, 'Shelf').message, /offset paging can miss/);
					libAssert.match(libSyncPaging.validateSyncConfig({ Sweep: true, Paging: 'Keyset' }, 'Shelf').message, /needs RunStamp/);
					libAssert.match(libSyncPaging.validateSyncConfig({ ChangeColumn: 'Version; DROP' }, 'Shelf').message, /simple column/);
					libAssert.match(libSyncPaging.validateSyncConfig({ Paging: 'Keyset', ChunkSize: 100 }, 'Shelf').message, /ChunkSize/);
					libAssert.match(libSyncPaging.validateSyncConfig({ OmitColumns: 'Spot' }, 'Shelf').message, /OmitColumns/);
					libAssert.match(libSyncPaging.validateSyncConfig({ OmitColumns: [ 'Spot; DROP' ] }, 'Shelf').message, /OmitColumns/);
				});
				test('the sweep limit is a share of the rows written, never below 50', function ()
				{
					libAssert.strictEqual(libSyncPaging.getSweepLimit({}, 100), 50);
					libAssert.strictEqual(libSyncPaging.getSweepLimit({}, 10000), 500);
					libAssert.strictEqual(libSyncPaging.getSweepLimit({ SweepLimitPercent: 1 }, 10000), 100);
				});
				test('duplicate-key errors are recognised across databases', function ()
				{
					for (const tmpMessage of [ 'duplicate key value violates unique constraint "x"', 'Duplicate entry \'a\' for key', 'ORA-00001: unique constraint violated', 'UNIQUE constraint failed: t.c' ])
					{
						libAssert.ok(libSyncPaging.isDuplicateKeyError(tmpMessage), tmpMessage);
					}
					libAssert.ok(!libSyncPaging.isDuplicateKeyError('value too long'));
				});
				test('an unresolved run parameter reads as absent', function ()
				{
					libAssert.strictEqual(libSyncPaging.sanitizeRunParameter('{~D:Record.Operation.ChangedSince~}'), '');
					libAssert.strictEqual(libSyncPaging.sanitizeRunParameter(13646748963), '13646748963');
					libAssert.strictEqual(libSyncPaging.sanitizeRunParameter('103'), '103');
				});
			}
		);

		suite
		(
			'Paging over a source that changes during the read',
			function ()
			{
				// After the first batch, a book is inserted ahead of the cursor's
				// position, and one already read is removed.
				let fShiftBehindCursor = (pReadNumber, pSource) =>
				{
					if (pReadNumber === 2)
					{
						pSource.push({ Shelf: 'A  ', Slot: 0, Title: 'Book A0', Version: 500 });
					}
				};

				test('offset paging re-reads a row and the run stamp catches it (the failure keyset paging fixes)', async function ()
				{
					let tmpRun = await runSync({ GUIDKey: GUID_KEY, RunStamp: STAMP }, { OnRead: fShiftBehindCursor });
					libAssert.ok(tmpRun.error, 'the offset-paged run should fail');
					libAssert.match(tmpRun.error.message, /shared a GUID/);
				});
				test('keyset paging reads each row once, and the catch-up pass adds the row inserted behind the cursor', async function ()
				{
					let tmpSource = makeShelves();
					let tmpRun = await runSync(SYNC, { Source: tmpSource, OnRead: fShiftBehindCursor });
					libAssert.strictEqual(tmpRun.error, null, tmpRun.error && tmpRun.error.message);
					libAssert.strictEqual(tmpRun.result.Outputs.Collapsed, 0);
					libAssert.strictEqual(tmpRun.result.Outputs.ChangeToken, '111');
					libAssert.strictEqual(tmpRun.result.Outputs.CatchUp.Written, 1);
					libAssert.deepStrictEqual(liveRows(tmpRun.target), sourceRows(tmpSource));
					libAssert.ok(tmpRun.sourceReads.slice(1).every((pFilter) => pFilter.indexOf('~GT~') > -1), 'every read after the first seeks past a key');
				});
				test('an edit after its row was read lands through the catch-up pass', async function ()
				{
					let tmpSource = makeShelves();
					let tmpRun = await runSync(SYNC,
						{
							Source: tmpSource,
							OnRead: (pReadNumber, pSource) =>
							{
								if (pReadNumber === 3)
								{
									Object.assign(pSource[0], { Title: 'Book A1, second edition', Version: 900 });
								}
							}
						});
					libAssert.strictEqual(tmpRun.error, null, tmpRun.error && tmpRun.error.message);
					libAssert.ok(liveRows(tmpRun.target).indexOf('A  |1=Book A1, second edition') > -1);
					libAssert.deepStrictEqual(liveRows(tmpRun.target), sourceRows(tmpSource));
				});
				test('a key read back at less precision than it is stored reads each row once, losing none', async function ()
				{
					let tmpSource = [ 1.0011, 1.0012, 1.0021, 1.0022, 1.0031, 1.0032, 1.0041, 1.0042 ].map((pAt, pIndex) => ({ Shelf: 'E  ', At: pAt, Title: `Ledger ${pIndex}`, Version: 10 + pIndex }));
					let tmpRun = await runSync(Object.assign({}, SYNC, { GUIDKey: { Columns: [ 'Shelf', 'At', 'Title' ], Prefix: 'BK_' } }),
						{
							Source: tmpSource, SortField: 'Shelf,At',
							ReadAs: (pRow) => Object.assign({}, pRow, { At: Math.floor(pRow.At * 1000) / 1000 })
						});
					libAssert.strictEqual(tmpRun.error, null, tmpRun.error && tmpRun.error.message);
					libAssert.strictEqual(tmpRun.result.Outputs.Collapsed, 0);
					libAssert.ok(tmpRun.result.Outputs.KeysetRepeats > 0, 'the guard was exercised');
					libAssert.deepStrictEqual(tmpRun.target.map((pRow) => pRow.Title).sort(), tmpSource.map((pRow) => pRow.Title).sort());
				});
				test('a re-run keeps every target ID and changes nothing', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					let tmpIDs = tmpFirst.target.map((pRow) => `${pRow.GUIDBookMirror}=${pRow.IDBookMirror}`).sort();
					let tmpSecond = await runSync(SYNC, { Source: tmpSource, Target: tmpFirst.target, WorkItemHash: 'wi-2' });
					libAssert.strictEqual(tmpSecond.error, null, tmpSecond.error && tmpSecond.error.message);
					libAssert.strictEqual(tmpSecond.result.Outputs.Swept, 0);
					libAssert.deepStrictEqual(tmpSecond.target.map((pRow) => `${pRow.GUIDBookMirror}=${pRow.IDBookMirror}`).sort(), tmpIDs);
				});
			}
		);

		suite
		(
			'Sweep',
			function ()
			{
				test('rows gone from the source are removed after a clean full pass', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					tmpSource.splice(5, 2);
					let tmpSecond = await runSync(SYNC, { Source: tmpSource, Target: tmpFirst.target, WorkItemHash: 'wi-2' });
					libAssert.strictEqual(tmpSecond.error, null, tmpSecond.error && tmpSecond.error.message);
					libAssert.strictEqual(tmpSecond.result.Outputs.Swept, 2);
					libAssert.deepStrictEqual(liveRows(tmpSecond.target), sourceRows(tmpSource));
				});
				test('a full pass that read nothing never sweeps, however small the table', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					let tmpSecond = await runSync(SYNC, { Source: [], Target: tmpFirst.target, WorkItemHash: 'wi-2' });
					libAssert.ok(tmpSecond.error);
					libAssert.match(tmpSecond.error.message, /read no rows from Book, and 12 target row\(s\) would be removed\. Nothing was removed\./);
					libAssert.strictEqual(liveRows(tmpSecond.target).length, 12);
				});
				test('the sweep is refused above the limit (limit below the row count)', async function ()
				{
					let tmpRows = [];
					for (let i = 0; i < 120; i++)
					{
						tmpRows.push({ Shelf: 'D  ', Slot: i, Title: `Book D${i}`, Version: i });
					}
					let tmpFirst = await runSync(SYNC, { Source: tmpRows, BatchSize: 50, WorkItemHash: 'wi-1' });
					let tmpSecond = await runSync(SYNC, { Source: tmpRows.slice(0, 60), BatchSize: 50, Target: tmpFirst.target, WorkItemHash: 'wi-2' });
					libAssert.ok(tmpSecond.error);
					libAssert.match(tmpSecond.error.message, /60 row\(s\) were not stamped by this pass, more than the limit of 50\. Nothing was removed\./);
					libAssert.strictEqual(liveRows(tmpSecond.target).length, 120);
				});
				test('a stage with a source filter refuses to sweep, and writes nothing', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					let tmpSecond = await runSync(SYNC, { Source: tmpSource, Target: tmpFirst.target, FilterExpression: 'FBV~Shelf~EQ~A%20%20', WorkItemHash: 'wi-2' });
					libAssert.ok(tmpSecond.error);
					libAssert.match(tmpSecond.error.message, /Sweep does not combine with a FilterExpression/);
					libAssert.strictEqual(liveRows(tmpSecond.target).length, 12);
					libAssert.ok(tmpSecond.target.every((pRow) => pRow.LastRunStamp === 'wi-1'), 'nothing was written');
					libAssert.match(libSyncPaging.validateSyncConfig(Object.assign({ FilterExpression: 'FBV~Shelf~EQ~A' }, SYNC), 'Shelf,Slot').message, /FilterExpression/);
				});
				test('a pass with write errors does not sweep', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					tmpSource.splice(0, 1);
					let tmpSecond = await runSync(SYNC,
						{
							Source: tmpSource, Target: tmpFirst.target, WorkItemHash: 'wi-2',
							FailDispatch: (pWorkItem) => (((pWorkItem.Settings || {}).Method === 'PUT') && (pWorkItem.Settings.Body.indexOf('Book B1') > -1)) ? { Status: 400 } : null
						});
					libAssert.strictEqual(tmpSecond.result.Outputs.Swept, 0);
					libAssert.ok(tmpSecond.result.Log.some((pLine) => /Sweep skipped/.test(pLine)));
					libAssert.strictEqual(liveRows(tmpSecond.target).length, 12);
				});
				test('a key that comes back after its row was swept is undeleted, not duplicated', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					let tmpRemoved = tmpSource.splice(2, 1)[0];
					let tmpSecond = await runSync(SYNC, { Source: tmpSource, Target: tmpFirst.target, WorkItemHash: 'wi-2' });
					libAssert.strictEqual(tmpSecond.result.Outputs.Swept, 1);
					tmpSource.push(Object.assign({}, tmpRemoved, { Title: 'Book A3, returned', Version: 700 }));
					let tmpThird = await runSync(SYNC, { Source: tmpSource, Target: tmpSecond.target, WorkItemHash: 'wi-3' });
					libAssert.strictEqual(tmpThird.error, null, tmpThird.error && tmpThird.error.message);
					libAssert.strictEqual(tmpThird.result.Outputs.Revived, 1);
					libAssert.strictEqual(tmpThird.result.Outputs.Errors, 0);
					libAssert.strictEqual(tmpThird.target.length, 12, 'no second row for the returning key');
					libAssert.deepStrictEqual(liveRows(tmpThird.target), sourceRows(tmpSource));
				});
				test('a source with no usable key pages by a row locator that is not written, and its edits and removals are swept', async function ()
				{
					let tmpConfig = Object.assign({}, SYNC, { GUIDKey: { Columns: [ 'Shelf', 'Slot', 'Title' ], Prefix: 'BK_' }, OmitColumns: [ 'Spot' ] });
					let tmpSource = makeShelves().map((pRow, pIndex) => Object.assign({ Spot: `R${String(pIndex).padStart(4, '0')}` }, pRow));
					let tmpFirst = await runSync(tmpConfig, { Source: tmpSource, SortField: 'Spot', WorkItemHash: 'wi-1' });
					libAssert.strictEqual(tmpFirst.error, null, tmpFirst.error && tmpFirst.error.message);
					libAssert.strictEqual(tmpFirst.target.length, 12);
					libAssert.ok(tmpFirst.target.every((pRow) => !Object.prototype.hasOwnProperty.call(pRow, 'Spot')), 'the locator is not written');
					tmpSource.splice(5, 1);
					Object.assign(tmpSource[2], { Title: 'Book A3, second edition', Version: 900 });
					let tmpSecond = await runSync(tmpConfig, { Source: tmpSource, Target: tmpFirst.target, SortField: 'Spot', WorkItemHash: 'wi-2' });
					libAssert.strictEqual(tmpSecond.error, null, tmpSecond.error && tmpSecond.error.message);
					libAssert.strictEqual(tmpSecond.result.Outputs.Swept, 2, 'the removed row and the edited row\'s old version');
					libAssert.deepStrictEqual(liveRows(tmpSecond.target), sourceRows(tmpSource));
				});
			}
		);

		suite
		(
			'Change token',
			function ()
			{
				test('a run given ChangedSince reads only the rows changed since, and does not sweep', async function ()
				{
					let tmpSource = makeShelves();
					let tmpFirst = await runSync(SYNC, { Source: tmpSource, WorkItemHash: 'wi-1' });
					let tmpToken = tmpFirst.result.Outputs.ChangeToken;
					Object.assign(tmpSource[4], { Title: 'Book B1, revised', Version: 300 });
					tmpSource.splice(0, 1);
					let tmpSecond = await runSync(SYNC, { Source: tmpSource, Target: tmpFirst.target, ChangedSince: tmpToken, WorkItemHash: 'wi-2' });
					libAssert.strictEqual(tmpSecond.error, null, tmpSecond.error && tmpSecond.error.message);
					libAssert.strictEqual(tmpSecond.result.Outputs.Pass, 'Changes');
					libAssert.strictEqual(tmpSecond.result.Outputs.Pulled, 1);
					libAssert.strictEqual(tmpSecond.result.Outputs.Swept, undefined);
					libAssert.strictEqual(tmpSecond.result.Outputs.ChangeToken, '300');
					libAssert.ok(liveRows(tmpSecond.target).indexOf('B  |1=Book B1, revised') > -1);
					libAssert.strictEqual(liveRows(tmpSecond.target).length, 12, 'a changes-only run leaves deleted rows for the next full pass');
				});
				test('an unresolved ChangedSince template means a full pass', async function ()
				{
					let tmpRun = await runSync(SYNC, { ChangedSince: '{~D:Record.Operation.ChangedSince~}' });
					libAssert.strictEqual(tmpRun.error, null, tmpRun.error && tmpRun.error.message);
					libAssert.strictEqual(tmpRun.result.Outputs.Pass, 'Full');
					libAssert.strictEqual(tmpRun.result.Outputs.Written, 12);
				});
			}
		);

		suite
		(
			'Transient failures',
			function ()
			{
				test('a read that hits a connection reset is replayed', async function ()
				{
					let tmpFailed = false;
					let tmpRun = await runSync(SYNC,
						{
							FailDispatch: (pWorkItem) =>
							{
								if (!tmpFailed && ((pWorkItem.Settings || {}).Path || '').indexOf('/1.0/src-conn/') === 0)
								{
									tmpFailed = true;
									return { Error: 'read ECONNRESET' };
								}
								return null;
							}
						});
					libAssert.strictEqual(tmpRun.error, null, tmpRun.error && tmpRun.error.message);
					libAssert.strictEqual(tmpRun.result.Outputs.Retries, 1);
					libAssert.strictEqual(liveRows(tmpRun.target).length, 12);
				});
				test('an upsert whose socket hung up is replayed', async function ()
				{
					let tmpFailed = false;
					let tmpRun = await runSync(SYNC,
						{
							FailDispatch: (pWorkItem) =>
							{
								if (!tmpFailed && ((pWorkItem.Settings || {}).Method === 'PUT'))
								{
									tmpFailed = true;
									return { Error: 'socket hang up' };
								}
								return null;
							}
						});
					libAssert.strictEqual(tmpRun.error, null, tmpRun.error && tmpRun.error.message);
					libAssert.strictEqual(tmpRun.result.Outputs.Retries, 1);
					libAssert.strictEqual(tmpRun.result.Outputs.Written, 12);
				});
				test('a read that keeps failing stops the run after DispatchAttempts', async function ()
				{
					let tmpRun = await runSync(Object.assign({}, SYNC, { DispatchAttempts: 2 }),
						{
							FailDispatch: (pWorkItem) => (((pWorkItem.Settings || {}).Path || '').indexOf('/1.0/src-conn/') === 0) ? { Error: 'read ECONNRESET' } : null
						});
					libAssert.ok(tmpRun.error);
					libAssert.match(tmpRun.error.message, /ECONNRESET/);
				});
				test('a source error that is not transient is not replayed', async function ()
				{
					let tmpRun = await runSync(SYNC,
						{
							FailDispatch: (pWorkItem) => (((pWorkItem.Settings || {}).Path || '').indexOf('/1.0/src-conn/') === 0) ? { Status: 500 } : null
						});
					libAssert.ok(tmpRun.error);
					libAssert.strictEqual(tmpRun.dispatches, 3, 'ListConnections, the aggregate, and one read');
				});
			}
		);

		suite
		(
			'Compile',
			function ()
			{
				let fCompile = (pConfiguration) =>
				{
					let tmpFable = new libPict({ Product: 'CloneStreamSyncCompile', LogStreams: [ { streamtype: 'console', level: 'fatal' } ] });
					tmpFable.serviceManager.addServiceType('DataMapperConnectionBridge', libConnectionBridge);
					let tmpBridge = tmpFable.serviceManager.instantiateServiceProvider('DataMapperConnectionBridge');
					return tmpBridge._compileCloneToOperation(
						{
							Hash: 'op-1', OperationType: 'PassthroughClone', SourceEntity: 'Book', SourceBeaconName: 'src', SourceConnectionHash: 'src-conn',
							TargetBeaconName: 'tgt', TargetConnectionHash: 'tgt-conn', OperationConfiguration: pConfiguration
						});
				};
				test('the sync options reach the stream, and ChangedSince comes from the trigger', function ()
				{
					let tmpOperation = fCompile(Object.assign({ Entity: 'BookMirror', SortField: 'Shelf,Slot', DispatchAttempts: 4 }, SYNC));
					let tmpData = tmpOperation.Graph.Nodes.find((pNode) => pNode.Hash === 'clone').Data;
					let tmpStream = JSON.parse(tmpData.OperationConfiguration);
					libAssert.deepStrictEqual([ tmpStream.Paging, tmpStream.ChangeColumn, tmpStream.Sweep, tmpStream.ReviveDeleted, tmpStream.DispatchAttempts ], [ 'Keyset', 'Version', true, true, 4 ]);
					libAssert.strictEqual(tmpData.ChangedSince, '{~D:Record.Operation.ChangedSince~}');
				});
				test('OmitColumns reaches the stream', function ()
				{
					let tmpOperation = fCompile(Object.assign({ Entity: 'BookMirror', SortField: 'Spot', OmitColumns: [ 'Spot' ] }, SYNC));
					let tmpStream = JSON.parse(tmpOperation.Graph.Nodes.find((pNode) => pNode.Hash === 'clone').Data.OperationConfiguration);
					libAssert.deepStrictEqual(tmpStream.OmitColumns, [ 'Spot' ]);
				});
				test('without a change column there is no ChangedSince template', function ()
				{
					let tmpOperation = fCompile({ Entity: 'BookMirror', GUIDKey: GUID_KEY });
					libAssert.strictEqual(tmpOperation.Graph.Nodes.find((pNode) => pNode.Hash === 'clone').Data.ChangedSince, '');
				});
			}
		);
	}
);
