/**
 * Retold Data Mapper — CloneStream run stamp Suite
 *
 * OperationConfiguration.RunStamp writes the work item's identity into one
 * target column on every row, then counts the target rows that carry it. A
 * count below what was written means records shared a GUID and overwrote each
 * other. These drive the stream against an in-memory target that upserts by
 * GUID, the way meadow does, so a collision really collapses rows.
 */
const libAssert = require('assert');
const libPict = require('pict');
const libBeaconProvider = require('../source/services/DataMapper-BeaconProvider.js');
const libConnectionBridge = require('../source/services/DataMapper-ConnectionBridge.js');
const libRunStamp = require('../source/services/DataMapper-RunStamp.js');

const DISTINCT_ROWS =
	[
		{ ISBN: '0-441-17271-7', Edition: 2, Title: 'Dune' },
		{ ISBN: '0-441-17271-7', Edition: 3, Title: 'Dune' },
		{ ISBN: '0-553-29335-4', Edition: 1, Title: 'Foundation' }
	];

// The second and fourth records share ISBN + Edition, so they resolve to one GUID.
const COLLIDING_ROWS =
	[
		{ ISBN: '0-441-17271-7', Edition: 2, Title: 'Dune' },
		{ ISBN: '0-553-29335-4', Edition: 1, Title: 'Foundation' },
		{ ISBN: '0-345-39180-2', Edition: 1, Title: 'Hyperion' },
		{ ISBN: '0-553-29335-4', Edition: 1, Title: 'Foundation (reprint)' }
	];

const GUID_KEY = { Columns: [ 'ISBN', 'Edition' ], Prefix: 'BK_' };
const STAMP = { Column: 'LastRunStamp' };

/**
 * @typedef {object} RunOptions
 * @property {Array<object>} [Rows] - source rows
 * @property {number} [BatchSize] - records per read
 * @property {object} [WorkItem] - work item identity fields merged onto the work item
 * @property {Array<object>} [ExistingRows] - target rows present before the run
 * @property {number} [CountStatus] - HTTP status the Count answers with
 * @property {number} [ExtraStamped] - rows the Count reports beyond the real ones
 */

/**
 * Drive one CloneStream run and capture what reached the target.
 *
 * @param {object} pOperationConfiguration - the bundled OperationConfiguration
 * @param {RunOptions} [pOptions] - source, target and work item shape
 * @return {Promise<{ error: Error|null, result: object, table: Map<string, object>, upserts: number, countPaths: Array<string>, reads: number }>}
 */
function runCloneStream(pOperationConfiguration, pOptions)
{
	let tmpOptions = pOptions || {};
	let tmpRows = tmpOptions.Rows || DISTINCT_ROWS;
	let tmpBatchSize = tmpOptions.BatchSize || 500;
	return new Promise((fResolve) =>
	{
		let tmpHandlers = {};
		let tmpFable = new libPict({ Product: 'CloneStreamRunStampTest', LogStreams: [ { streamtype: 'console', level: 'fatal' } ] });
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

		let tmpTable = new Map();
		for (const tmpRow of (tmpOptions.ExistingRows || []))
		{
			tmpTable.set(tmpRow.GUIDBookMirror, Object.assign({}, tmpRow));
		}
		let tmpCapture = { upserts: 0, countPaths: [], reads: 0 };

		tmpProvider._Client = {};
		tmpProvider._dispatch = (pWorkItem, fCallback) =>
		{
			const tmpSettings = pWorkItem.Settings || {};
			const tmpPath = tmpSettings.Path || '';
			if ((tmpSettings.Method === 'GET') && (tmpPath.indexOf('/Count/') > -1))
			{
				tmpCapture.countPaths.push(tmpPath);
				if (tmpOptions.CountStatus)
				{
					return setImmediate(() => fCallback(null, { Outputs: { Status: tmpOptions.CountStatus, Body: '{"Error":"column does not exist"}' } }));
				}
				const tmpMatch = tmpPath.match(/FBV~(\w+)~EQ~(.*)$/);
				const tmpColumn = tmpMatch[1];
				const tmpValue = decodeURIComponent(tmpMatch[2]);
				let tmpCount = 0;
				for (const tmpRow of tmpTable.values())
				{
					if (tmpRow[tmpColumn] === tmpValue)
					{
						tmpCount++;
					}
				}
				tmpCount += (tmpOptions.ExtraStamped || 0);
				return setImmediate(() => fCallback(null, { Outputs: { Status: 200, Body: JSON.stringify({ Count: tmpCount }) } }));
			}
			if (tmpSettings.Method === 'GET')
			{
				tmpCapture.reads++;
				const tmpParts = tmpPath.split('/');
				const tmpOffset = parseInt(tmpParts[tmpParts.length - 2], 10);
				const tmpBody = tmpRows.slice(tmpOffset, tmpOffset + tmpBatchSize);
				return setImmediate(() => fCallback(null, { Outputs: { Status: 200, Body: JSON.stringify(tmpBody) } }));
			}
			const tmpBody = JSON.parse(tmpSettings.Body);
			tmpCapture.upserts += tmpBody.length;
			for (const tmpRow of tmpBody)
			{
				tmpTable.set(tmpRow.GUIDBookMirror, Object.assign(tmpTable.get(tmpRow.GUIDBookMirror) || {}, tmpRow));
			}
			return setImmediate(() => fCallback(null,
				{
					Outputs:
					{
						Status: 200, Body: '{}',
						Headers: { 'x-meadow-upsert-succeeded': String(tmpBody.length), 'x-meadow-upsert-errored': '0' }
					}
				}));
		};

		let tmpWorkItem = Object.assign(
			{
				WorkItemHash: 'wi-0001',
				RunID: 'run-0001',
				Settings:
				{
					SourceBeaconName: 'src', SourceConnectionHash: 'src-conn', SourceEntity: 'Book',
					TargetBeaconName: 'tgt', TargetConnectionHash: 'tgt-conn', TargetEntity: 'BookMirror',
					GUIDName: 'GUIDBookMirror', BatchSize: tmpBatchSize, SortField: '',
					OperationConfiguration: JSON.stringify(pOperationConfiguration)
				}
			}, tmpOptions.WorkItem || {});

		tmpHandlers['DataMapperRecords:CloneStream'].Handler(tmpWorkItem, {},
			(pError, pResult) => fResolve(Object.assign({ error: pError || null, result: pResult, table: tmpTable }, tmpCapture)),
			() => {});
	});
}

/**
 * @param {object} pCfg - OperationConfiguration
 * @return {object} a PassthroughClone operation
 */
function cloneOp(pCfg)
{
	return {
		OperationType: 'PassthroughClone', Hash: 'clone-book',
		SourceBeaconName: 'src', SourceConnectionHash: 'src-conn', SourceEntity: 'Book',
		TargetBeaconName: 'tgt', TargetConnectionHash: 'tgt-conn', TargetTable: 'BookMirror',
		OperationConfiguration: Object.assign({ Entity: 'BookMirror' }, pCfg)
	};
}

/**
 * @param {string} pMethod - ConnectionBridge prototype method
 * @param {object} pOp - the operation
 * @return {*} the method's result
 */
function bridge(pMethod, pOp)
{
	return libConnectionBridge.prototype[pMethod].call(Object.create(libConnectionBridge.prototype), pOp);
}

suite('CloneStream run stamp', function ()
{
	suite('the stream', function ()
	{
		test('every written row carries the work item hash, and a clean run reports the count', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP });
			libAssert.strictEqual(tmpRun.error, null);
			libAssert.deepStrictEqual([ ...tmpRun.table.values() ].map((pRow) => pRow.LastRunStamp), [ 'wi-0001', 'wi-0001', 'wi-0001' ]);
			const tmpOut = tmpRun.result.Outputs;
			libAssert.strictEqual(tmpOut.RunStamp, 'wi-0001');
			libAssert.strictEqual(tmpOut.Written, 3);
			libAssert.strictEqual(tmpOut.Stamped, 3);
			libAssert.strictEqual(tmpOut.Collapsed, 0);
			libAssert.strictEqual(tmpOut.Errors, 0);
		});

		test('the count asks the target for this stamp in the stamp column', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP });
			libAssert.deepStrictEqual(tmpRun.countPaths, [ '/1.0/tgt-conn/BookMirrors/Count/FilteredTo/FBV~LastRunStamp~EQ~wi-0001' ]);
		});

		test('rows stamped by an earlier run are not counted', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP },
				{ ExistingRows: [ { GUIDBookMirror: 'BK_untouched', LastRunStamp: 'wi-0000', Title: 'Withdrawn' } ] });
			libAssert.strictEqual(tmpRun.error, null);
			libAssert.strictEqual(tmpRun.result.Outputs.Stamped, 3);
			libAssert.strictEqual(tmpRun.table.get('BK_untouched').LastRunStamp, 'wi-0000');
		});

		test('a collision fails the run by default and names the count', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP }, { Rows: COLLIDING_ROWS });
			libAssert.ok(tmpRun.error, 'the run must fail');
			libAssert.match(tmpRun.error.message, /^CloneStream: Book → BookMirror: 4 records were written but only 3 rows carry this run's stamp: 1 record\(s\) shared a GUID/);
			libAssert.strictEqual(tmpRun.table.size, 3);
		});

		test('a collision across batches is caught the same way', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: Object.assign({ OnCollision: 'Fail' }, STAMP) }, { Rows: COLLIDING_ROWS, BatchSize: 2 });
			libAssert.ok(tmpRun.reads >= 2, 'the source must have been read in more than one batch');
			libAssert.match(tmpRun.error.message, /4 records were written but only 3 rows/);
		});

		test('in Report mode a collision is counted and the run succeeds', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: Object.assign({ OnCollision: 'Report' }, STAMP) }, { Rows: COLLIDING_ROWS });
			libAssert.strictEqual(tmpRun.error, null);
			const tmpOut = tmpRun.result.Outputs;
			libAssert.strictEqual(tmpOut.Written, 4);
			libAssert.strictEqual(tmpOut.Stamped, 3);
			libAssert.strictEqual(tmpOut.Collapsed, 1);
			libAssert.strictEqual(tmpOut.ErrorLog.filter((pEntry) => pEntry.Phase === 'RunStamp').length, 1);
			libAssert.match(tmpRun.result.Log[1], /1 record\(s\) shared a GUID/);
		});

		test('more stamped rows than written is reported, not failed', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP }, { ExtraStamped: 2 });
			libAssert.strictEqual(tmpRun.error, null);
			libAssert.strictEqual(tmpRun.result.Outputs.Collapsed, 0);
			libAssert.match(tmpRun.result.Outputs.ErrorLog[0].Error, /5 rows carry this run's stamp but the run wrote 3/);
		});

		test('a count the target refuses fails the run and says the check did not run', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP }, { CountStatus: 500 });
			libAssert.match(tmpRun.error.message, /wrote 3 record\(s\) but could not count the rows stamped \[wi-0001\] in LastRunStamp \(HTTP 500\).*did not run/);
		});

		test('the stamp falls back to the run id when the work item has no hash', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP }, { WorkItem: { WorkItemHash: '' } });
			libAssert.strictEqual(tmpRun.error, null);
			libAssert.strictEqual(tmpRun.result.Outputs.RunStamp, 'run-0001');
		});

		test('a work item with no identity fails before the source is read', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP }, { WorkItem: { WorkItemHash: '', RunID: '' } });
			libAssert.match(tmpRun.error.message, /needs the work item's identity/);
			libAssert.strictEqual(tmpRun.reads, 0);
		});

		test('RunStamp with ChunkSize is refused before the source is read', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: STAMP, ChunkSize: 100 });
			libAssert.match(tmpRun.error.message, /give RunStamp or ChunkSize, not both/);
			libAssert.strictEqual(tmpRun.reads, 0);
		});

		test('an invalid RunStamp is refused before the source is read', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, RunStamp: { Column: 'Last Run' } });
			libAssert.match(tmpRun.error.message, /^CloneStream: RunStamp.Column must be a column name/);
			libAssert.strictEqual(tmpRun.reads, 0);
		});

		test('it works with a GUIDTemplate too', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDTemplate: 'BK_{~D:Record.ISBN~}', RunStamp: STAMP });
			libAssert.match(tmpRun.error.message, /3 records were written but only 2 rows carry this run's stamp/);
		});

		test('without RunStamp nothing is stamped and nothing is counted', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY }, { Rows: COLLIDING_ROWS });
			libAssert.strictEqual(tmpRun.error, null);
			libAssert.strictEqual(tmpRun.countPaths.length, 0);
			libAssert.strictEqual(tmpRun.result.Outputs.RunStamp, undefined);
			libAssert.ok([ ...tmpRun.table.values() ].every((pRow) => pRow.LastRunStamp === undefined));
		});
	});

	suite('the rule', function ()
	{
		test('validation accepts a column with or without a mode', function ()
		{
			libAssert.strictEqual(libRunStamp.validateRunStampConfig({ Column: 'LastRunStamp' }), null);
			libAssert.strictEqual(libRunStamp.validateRunStampConfig({ Column: '_stamp2', OnCollision: 'Report' }), null);
		});

		test('validation names what is wrong', function ()
		{
			libAssert.match(libRunStamp.validateRunStampConfig('LastRunStamp').message, /must be an object/);
			libAssert.match(libRunStamp.validateRunStampConfig({}).message, /Column must be a column name/);
			libAssert.match(libRunStamp.validateRunStampConfig({ Column: '2nd' }).message, /Column must be a column name/);
			libAssert.match(libRunStamp.validateRunStampConfig({ Column: 'A~B' }).message, /Column must be a column name/);
			libAssert.match(libRunStamp.validateRunStampConfig({ Column: 'A', OnCollision: 'Ignore' }).message, /OnCollision must be one of Fail, Report/);
		});

		test('the stamp value is encoded into the count path', function ()
		{
			libAssert.strictEqual(libRunStamp.getStampCountPath('c', 'Book', 'S', 'a b/c'), '/1.0/c/Books/Count/FilteredTo/FBV~S~EQ~a%20b%2Fc');
		});

		test('the verdict', function ()
		{
			libAssert.deepStrictEqual(libRunStamp.judgeStampCount(3, 3), { Collapsed: 0, Problem: '' });
			libAssert.strictEqual(libRunStamp.judgeStampCount(5, 3).Collapsed, 2);
			libAssert.strictEqual(libRunStamp.judgeStampCount(3, 5).Collapsed, 0);
			libAssert.strictEqual(libRunStamp.judgeStampCount(0, 0).Problem, '');
		});
	});

	suite('compiling and validating a PassthroughClone', function ()
	{
		test('the compiler carries RunStamp onto the stream node', function ()
		{
			const tmpGraph = bridge('_compileCloneToOperation', cloneOp({ GUIDKey: GUID_KEY, RunStamp: { Column: 'LastRunStamp', OnCollision: 'Report' } }));
			const tmpNode = tmpGraph.Graph.Nodes.find((pNode) => pNode.Hash === 'clone');
			libAssert.deepStrictEqual(JSON.parse(tmpNode.Data.OperationConfiguration).RunStamp, { Column: 'LastRunStamp', OnCollision: 'Report' });
		});

		test('without RunStamp the compiled node is unchanged', function ()
		{
			const tmpGraph = bridge('_compileCloneToOperation', cloneOp({ GUIDKey: GUID_KEY }));
			const tmpNode = tmpGraph.Graph.Nodes.find((pNode) => pNode.Hash === 'clone');
			libAssert.deepStrictEqual(Object.keys(JSON.parse(tmpNode.Data.OperationConfiguration)), [ 'Projection', 'GUIDKey' ]);
		});

		test('validation names an invalid RunStamp', function ()
		{
			libAssert.match(bridge('_validateOperationConfiguration', cloneOp({ GUIDKey: GUID_KEY, RunStamp: { Column: 'LastRunStamp', OnCollision: 'Warn' } })).message, /^PassthroughClone: RunStamp.OnCollision must be one of/);
		});

		test('validation accepts a valid RunStamp', function ()
		{
			libAssert.strictEqual(bridge('_validateOperationConfiguration', cloneOp({ GUIDKey: GUID_KEY, RunStamp: STAMP })), null);
		});
	});
});
