/**
 * Retold Data Mapper — CloneStream key-hash GUID Suite
 *
 * OperationConfiguration.GUIDKey is the alternative to GUIDTemplate for a
 * source whose natural key is composite or unsafe in an address. These pin it
 * end to end: the compiler carries it to the stream node, validation accepts it
 * in place of a template, the stream stamps each upserted row with the hashed
 * key, and a record whose key can't be hashed stably stops the run instead of
 * being written under a merged or empty GUID.
 */
const libAssert = require('assert');
const libPict = require('pict');
const libBeaconProvider = require('../source/services/DataMapper-BeaconProvider.js');
const libConnectionBridge = require('../source/services/DataMapper-ConnectionBridge.js');
const libKeyHashGUID = require('../source/services/DataMapper-KeyHashGUID.js');

const SOURCE_ROWS =
	[
		{ ISBN: '0-441-17271-7', Edition: 2, Title: 'Dune', Shelf: 'SF/A-1  ' },
		{ ISBN: '0-441-17271-7', Edition: 3, Title: 'Dune', Shelf: 'SF/A-1  ' },
		{ ISBN: '0-553-29335-4', Edition: 1, Title: 'Foundation', Shelf: 'SF|B#2' }
	];

const GUID_KEY = { Columns: [ 'ISBN', 'Edition' ], Prefix: 'BK_' };

/**
 * Drive one CloneStream run against a source and report what it upserted.
 *
 * @param {object} pOperationConfiguration - the bundled OperationConfiguration
 * @param {Array<object>} [pRows] - the source rows (one batch, then empty)
 * @return {Promise<{ error: Error|null, result: object, upserted: Array<object>|null }>}
 */
function runCloneStream(pOperationConfiguration, pRows)
{
	return new Promise((fResolve) =>
	{
		let tmpHandlers = {};
		let tmpFable = new libPict({ Product: 'CloneStreamGUIDKeyTest', LogStreams: [ { streamtype: 'console', level: 'fatal' } ] });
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

		tmpProvider._Client = {};
		let tmpServed = false;
		let tmpUpserted = null;
		tmpProvider._dispatch = (pWorkItem, fCallback) =>
		{
			const tmpSettings = pWorkItem.Settings || {};
			if (tmpSettings.Method === 'GET')
			{
				const tmpBody = tmpServed ? [] : (pRows || SOURCE_ROWS);
				tmpServed = true;
				return setImmediate(() => fCallback(null, { Outputs: { Status: 200, Body: JSON.stringify(tmpBody) } }));
			}
			if (tmpSettings.Method === 'PUT')
			{
				tmpUpserted = JSON.parse(tmpSettings.Body);
			}
			return setImmediate(() => fCallback(null, { Outputs: { Status: 200, Body: '{}' } }));
		};

		tmpHandlers['DataMapperRecords:CloneStream'].Handler(
			{
				Settings:
				{
					SourceBeaconName: 'src', SourceConnectionHash: 'src-conn', SourceEntity: 'Book',
					TargetBeaconName: 'tgt', TargetConnectionHash: 'tgt-conn', TargetEntity: 'BookMirror',
					GUIDName: 'GUIDBookMirror', BatchSize: 500, SortField: '',
					OperationConfiguration: JSON.stringify(pOperationConfiguration)
				}
			},
			{},
			(pError, pResult) => fResolve({ error: pError || null, result: pResult, upserted: tmpUpserted }),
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

suite('CloneStream key-hash GUID', function ()
{
	suite('the stream', function ()
	{
		test('each upserted row carries the hash of its key columns', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY });
			libAssert.strictEqual(tmpRun.error, null);
			const fExpected = libKeyHashGUID.compileKeyHashGUID(GUID_KEY);
			libAssert.deepStrictEqual(tmpRun.upserted.map((pRow) => pRow.GUIDBookMirror), SOURCE_ROWS.map(fExpected));
			libAssert.strictEqual(tmpRun.upserted[0].GUIDBookMirror, 'BK_4592f9a920ddd64d782a440fb2fe5339');
		});

		test('rows that differ only outside the key would share a GUID; rows that differ in it do not', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY });
			libAssert.strictEqual(new Set(tmpRun.upserted.map((pRow) => pRow.GUIDBookMirror)).size, 3);
		});

		test('the source values pass through unchanged, untrimmed', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY });
			libAssert.strictEqual(tmpRun.upserted[0].Shelf, 'SF/A-1  ');
			libAssert.strictEqual(tmpRun.upserted[2].Shelf, 'SF|B#2');
		});

		test('the GUID is taken from the source record even when the projection drops the key columns', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, Projection: { Title: '{~D:Record.Title~}' } });
			libAssert.deepStrictEqual(Object.keys(tmpRun.upserted[0]).sort(), [ 'GUIDBookMirror', 'Title' ]);
			libAssert.strictEqual(tmpRun.upserted[0].GUIDBookMirror, 'BK_4592f9a920ddd64d782a440fb2fe5339');
		});

		test('a record missing a key column stops the run before anything is written', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY }, [ SOURCE_ROWS[0], { ISBN: '0-553-29335-4', Title: 'Foundation' } ]);
			libAssert.ok(tmpRun.error, 'the run must fail');
			libAssert.match(tmpRun.error.message, /Book record at offset 1: key column \[Edition\] is absent/);
			libAssert.strictEqual(tmpRun.upserted, null);
		});

		test('an integer beyond 2^53 delivered as a number stops the run', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY }, [ { ISBN: 'x', Edition: 2 ** 60 } ]);
			libAssert.match(tmpRun.error.message, /integer beyond 2\^53/);
		});

		test('an invalid GUIDKey fails the task without reading the source', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: { Columns: [] } });
			libAssert.match(tmpRun.error.message, /^CloneStream: GUIDKey.Columns must be a non-empty array/);
			libAssert.strictEqual(tmpRun.upserted, null);
		});

		test('GUIDKey alongside GUIDTemplate is refused', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDKey: GUID_KEY, GUIDTemplate: 'BK_{~D:Record.ISBN~}' });
			libAssert.match(tmpRun.error.message, /both GUIDTemplate and GUIDKey/);
		});

		test('without GUIDKey the template path is unchanged', async function ()
		{
			const tmpRun = await runCloneStream({ GUIDTemplate: 'BK_{~D:Record.ISBN~}_{~D:Record.Edition~}' });
			libAssert.strictEqual(tmpRun.error, null);
			libAssert.strictEqual(tmpRun.upserted[0].GUIDBookMirror, 'BK_0-441-17271-7_2');
		});
	});

	suite('compiling and validating a PassthroughClone', function ()
	{
		test('the compiler carries GUIDKey onto the stream node', function ()
		{
			const tmpGraph = bridge('_compileCloneToOperation', cloneOp({ GUIDKey: GUID_KEY }));
			const tmpNode = tmpGraph.Graph.Nodes.find((pNode) => pNode.Hash === 'clone');
			const tmpCfg = JSON.parse(tmpNode.Data.OperationConfiguration);
			libAssert.deepStrictEqual(tmpCfg.GUIDKey, GUID_KEY);
			libAssert.strictEqual(tmpCfg.GUIDTemplate, undefined);
		});

		test('the compiler still carries GUIDTemplate when there is no GUIDKey', function ()
		{
			const tmpGraph = bridge('_compileCloneToOperation', cloneOp({ GUIDTemplate: 'BK_{~D:Record.ISBN~}' }));
			const tmpNode = tmpGraph.Graph.Nodes.find((pNode) => pNode.Hash === 'clone');
			libAssert.strictEqual(JSON.parse(tmpNode.Data.OperationConfiguration).GUIDTemplate, 'BK_{~D:Record.ISBN~}');
		});

		test('validation accepts GUIDKey in place of GUIDTemplate', function ()
		{
			libAssert.strictEqual(bridge('_validateOperationConfiguration', cloneOp({ GUIDKey: GUID_KEY })), null);
		});

		test('validation names an invalid GUIDKey', function ()
		{
			libAssert.match(bridge('_validateOperationConfiguration', cloneOp({ GUIDKey: { Columns: [ 'ISBN', 'ISBN' ] } })).message, /PassthroughClone: GUIDKey.Columns lists \[ISBN\] more than once/);
		});

		test('validation refuses GUIDKey alongside GUIDTemplate', function ()
		{
			libAssert.match(bridge('_validateOperationConfiguration', cloneOp({ GUIDKey: GUID_KEY, GUIDTemplate: 'BK_{~D:Record.ISBN~}' })).message, /not both/);
		});

		test('validation still requires one of the two', function ()
		{
			libAssert.match(bridge('_validateOperationConfiguration', cloneOp({})).message, /requires OperationConfiguration.GUIDTemplate .* or GUIDKey/);
		});
	});
});
