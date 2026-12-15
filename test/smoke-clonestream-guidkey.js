#!/usr/bin/env node
'use strict';
/**
 * Smoke test — PassthroughClone with a key-hash GUID through a real mesh.
 *
 * The unit suites stub the dispatch. This boots an Ultravisor, two databeacons
 * over SQLite files, and the mapper as a beacon, then runs a compiled
 * PassthroughClone whose GUID comes from OperationConfiguration.GUIDKey. The
 * source table has only a composite natural key (no ID or GUID column), with
 * key values carrying characters that are unsafe in an address. It checks:
 *
 *   - every source row lands once, under the GUID the hash rule predicts;
 *   - a second run upserts in place: same row count, same IDs, edits applied;
 *   - a GUIDKey naming a column the source lacks fails the run and writes nothing.
 *
 *   node test/smoke-clonestream-guidkey.js
 */
const libPath = require('path');
const libFs = require('fs');
const libOS = require('os');
const libHTTP = require('http');
const { DatabaseSync: libSQLite } = require('node:sqlite');

const libPict = require('pict');
const libFable = require('fable');
const libMeadowConnectionManager = require('meadow-connection-manager');
const libRetoldDataBeacon = require('retold-databeacon');
const libUltravisor = require('ultravisor');
const libUltravisorAPIServer = require('ultravisor/source/web_server/Ultravisor-API-Server.cjs');
const libBeaconService = require('ultravisor-beacon');

const libDataMapperBeaconProvider = require('../source/services/DataMapper-BeaconProvider.js');
const libConnectionBridge = require('../source/services/DataMapper-ConnectionBridge.js');
const libKeyHashGUID = require('../source/services/DataMapper-KeyHashGUID.js');

const ULTRAVISOR_PORT = 18522;
const SOURCE_BEACON_PORT = 18490;
const TARGET_BEACON_PORT = 18491;
const MAPPER_NAME = 'smoke-data-mapper';

const GUID_KEY = { Columns: [ 'ISBN', 'Edition' ], Prefix: 'BK_' };

const SOURCE_ROWS =
	[
		[ '0-441-17271-7', 2, 'Dune', 'SF/A-1  ' ],
		[ '0-441-17271-7', 3, 'Dune', 'SF/A-1' ],
		[ '0-553-29335-4', 1, 'Foundation', 'SF|B#2' ],
		[ 'a|b', 1, 'Separator in key', '%7C' ],
		[ 'a', 1, 'Separator neighbour', null ],
		[ 'pad   ', 1, 'Trailing spaces in key', 'x' ],
		[ '  lead', 1, 'Leading spaces in key', 'y' ],
		[ '50%/off#1?', 7, 'Unsafe characters in key', 'z' ]
	];

let _Pass = 0;
let _Fail = 0;
let _Servers = [];
let _MapperBeacon = null;
let _UltravisorFable = null;

/**
 * @param {string} pLabel - what is being checked
 * @param {boolean} pCondition - whether it held
 * @param {string} [pDetail] - shown on failure
 */
function check(pLabel, pCondition, pDetail)
{
	if (pCondition)
	{
		_Pass++;
		console.log(`  [ok]   ${pLabel}`);
	}
	else
	{
		_Fail++;
		console.log(`  [fail] ${pLabel}${pDetail ? ' — ' + pDetail : ''}`);
	}
}

/**
 * @param {number} pPort - local port
 * @param {string} pMethod - HTTP method
 * @param {string} pPath - request path
 * @param {object} [pBody] - JSON body
 * @return {Promise<*>} the parsed response
 */
function request(pPort, pMethod, pPath, pBody)
{
	return new Promise((fResolve, fReject) =>
	{
		let tmpBody = pBody ? JSON.stringify(pBody) : '';
		let tmpHeaders = { 'Content-Type': 'application/json' };
		if (tmpBody)
		{
			tmpHeaders['Content-Length'] = Buffer.byteLength(tmpBody);
		}
		let tmpRequest = libHTTP.request({ hostname: '127.0.0.1', port: pPort, path: pPath, method: pMethod, headers: tmpHeaders },
			(pResponse) =>
			{
				let tmpChunks = [];
				pResponse.on('data', (pChunk) => tmpChunks.push(pChunk));
				pResponse.on('end', () =>
				{
					let tmpRaw = Buffer.concat(tmpChunks).toString();
					try
					{
						fResolve(JSON.parse(tmpRaw));
					}
					catch (pError)
					{
						fResolve(tmpRaw);
					}
				});
			});
		tmpRequest.on('error', fReject);
		if (tmpBody)
		{
			tmpRequest.write(tmpBody);
		}
		tmpRequest.end();
	});
}

/**
 * @param {string} pDirectory - working directory for the SQLite files
 * @return {{ SourcePath: string, TargetPath: string }}
 */
function seedDatabases(pDirectory)
{
	let tmpSourcePath = libPath.join(pDirectory, 'source.sqlite');
	let tmpTargetPath = libPath.join(pDirectory, 'target.sqlite');

	let tmpSource = new libSQLite(tmpSourcePath);
	tmpSource.exec('CREATE TABLE Book (ISBN TEXT NOT NULL, Edition INTEGER NOT NULL, Title TEXT, Shelf TEXT)');
	let tmpInsert = tmpSource.prepare('INSERT INTO Book (ISBN, Edition, Title, Shelf) VALUES (?, ?, ?, ?)');
	for (const tmpRow of SOURCE_ROWS)
	{
		tmpInsert.run(...tmpRow);
	}
	tmpSource.close();

	let tmpTarget = new libSQLite(tmpTargetPath);
	tmpTarget.exec(`CREATE TABLE BookMirror (
		IDBookMirror INTEGER PRIMARY KEY AUTOINCREMENT,
		GUIDBookMirror TEXT NOT NULL DEFAULT '',
		CreateDate TEXT, CreatingIDUser INTEGER NOT NULL DEFAULT 0,
		UpdateDate TEXT, UpdatingIDUser INTEGER NOT NULL DEFAULT 0,
		Deleted INTEGER NOT NULL DEFAULT 0, DeleteDate TEXT, DeletingIDUser INTEGER NOT NULL DEFAULT 0,
		ISBN TEXT, Edition INTEGER, Title TEXT, Shelf TEXT)`);
	tmpTarget.close();

	return { SourcePath: tmpSourcePath, TargetPath: tmpTargetPath };
}

/**
 * @return {Promise<void>}
 */
function startUltravisor()
{
	return new Promise((fResolve, fReject) =>
	{
		_UltravisorFable = new libPict({ Product: 'Smoke-Ultravisor', LogNoisiness: 0, APIServerPort: ULTRAVISOR_PORT, LogStreams: [ { streamtype: 'console', level: 'error' } ] });
		let tmpRoot = libPath.dirname(require.resolve('ultravisor/package.json'));
		let tmpConfig = {};
		try
		{
			tmpConfig = JSON.parse(libFs.readFileSync(libPath.join(tmpRoot, '.ultravisor.json'), 'utf8'));
		}
		catch (pError)
		{
			tmpConfig = {};
		}
		tmpConfig.UltravisorAPIServerPort = ULTRAVISOR_PORT;
		tmpConfig.UltravisorWebInterfacePath = libPath.join(tmpRoot, 'webinterface', 'dist');
		_UltravisorFable.ProgramConfiguration = tmpConfig;
		_UltravisorFable.gatherProgramConfiguration = () => ({ GatherPhases: [], Settings: tmpConfig });
		for (const tmpService of [ 'TaskTypeRegistry', 'StateManager', 'ExecutionEngine', 'ExecutionManifest', 'HypervisorState', 'Hypervisor', 'BeaconCoordinator' ])
		{
			_UltravisorFable.serviceManager.addServiceType('Ultravisor' + tmpService, libUltravisor[tmpService]);
			_UltravisorFable.serviceManager.instantiateServiceProvider('Ultravisor' + tmpService);
		}
		_UltravisorFable.UltravisorTaskTypeRegistry.registerBuiltInTaskTypes();
		_UltravisorFable.serviceManager.addServiceType('UltravisorAPIServer', libUltravisorAPIServer);
		_UltravisorFable.serviceManager.instantiateServiceProvider('UltravisorAPIServer').start((pError) =>
		{
			if (pError)
			{
				return fReject(pError);
			}
			_Servers.push(_UltravisorFable);
			return fResolve();
		});
	});
}

/**
 * @param {string} pLabel - beacon label
 * @param {number} pPort - beacon API port
 * @param {string} pInternalPath - the beacon's own SQLite store
 * @return {Promise<object>} the beacon's fable
 */
function startDataBeacon(pLabel, pPort, pInternalPath)
{
	return new Promise((fResolve, fReject) =>
	{
		let tmpFable = new libPict({ Product: `Smoke-${pLabel}`, APIServerPort: pPort, LogStreams: [ { streamtype: 'console', level: 'error' } ], SQLite: { SQLiteFilePath: pInternalPath } });
		tmpFable.serviceManager.addServiceType('MeadowConnectionManager', libMeadowConnectionManager);
		tmpFable.serviceManager.instantiateServiceProvider('MeadowConnectionManager');
		tmpFable.MeadowConnectionManager.connect('databeacon', { Type: 'SQLite', SQLiteFilePath: pInternalPath }, (pError, pConnection) =>
		{
			if (pError)
			{
				return fReject(pError);
			}
			tmpFable.MeadowSQLiteProvider = pConnection.instance;
			tmpFable.settings.MeadowProvider = 'SQLite';
			tmpFable.serviceManager.addServiceType('RetoldDataBeacon', libRetoldDataBeacon);
			let tmpBeacon = tmpFable.serviceManager.instantiateServiceProvider('RetoldDataBeacon',
				{
					AutoCreateSchema: true, AutoStartOrator: true,
					FullMeadowSchemaPath: libPath.join(libPath.dirname(require.resolve('retold-databeacon/package.json')), 'model') + '/',
					FullMeadowSchemaFilename: 'MeadowModel-DataBeacon.json',
					Endpoints: { MeadowEndpoints: true, ConnectionBridge: true, SchemaIntrospector: true, DynamicEndpointManager: true, BeaconProvider: true, WebUI: false }
				});
			tmpBeacon.initializeService((pInitError) =>
			{
				if (pInitError)
				{
					return fReject(pInitError);
				}
				_Servers.push(tmpFable);
				return fResolve(tmpFable);
			});
		});
	});
}

/**
 * @param {number} pPort - beacon API port
 * @param {string} pName - connection name (its slug becomes the route hash)
 * @param {string} pFilePath - SQLite file holding the table
 * @param {string} pTable - table to expose
 * @return {Promise<void>}
 */
async function exposeTable(pPort, pName, pFilePath, pTable)
{
	let tmpCreated = await request(pPort, 'POST', '/beacon/connection', { Name: pName, Type: 'SQLite', Config: { SQLiteFilePath: pFilePath }, AutoConnect: true });
	let tmpID = tmpCreated.Connection ? tmpCreated.Connection.IDBeaconConnection : 0;
	await request(pPort, 'POST', `/beacon/connection/${tmpID}/connect`, {});
	await request(pPort, 'POST', `/beacon/connection/${tmpID}/introspect`, {});
	await request(pPort, 'POST', `/beacon/endpoint/${tmpID}/${pTable}/enable`, {});
}

/**
 * @param {string} pName - beacon name
 * @return {string} the coordinator's id for it
 */
function beaconID(pName)
{
	let tmpFound = Object.values(_UltravisorFable.UltravisorBeaconCoordinator._Beacons).find((pBeacon) => pBeacon.Name === pName);
	return tmpFound ? tmpFound.BeaconID : null;
}

/**
 * Pin each affinity key to its beacon so dispatch can't wander.
 */
function pinAffinity()
{
	let tmpExpiry = new Date(Date.now() + 3600000).toISOString();
	for (const tmpName of [ 'source-beacon', 'target-beacon', MAPPER_NAME ])
	{
		_UltravisorFable.UltravisorBeaconCoordinator._AffinityBindings[tmpName] = { AffinityKey: tmpName, BeaconID: beaconID(tmpName), RunHash: '', CreatedAt: new Date().toISOString(), ExpiresAt: tmpExpiry };
	}
}

/**
 * @return {Promise<void>}
 */
function startMapperBeacon()
{
	return new Promise((fResolve, fReject) =>
	{
		let tmpFable = new libFable({ Product: 'Smoke-DataMapper', LogStreams: [ { streamtype: 'console', level: 'error' } ] });
		tmpFable.addServiceTypeIfNotExists('UltravisorBeacon', libBeaconService);
		_MapperBeacon = tmpFable.instantiateServiceProviderWithoutRegistration('UltravisorBeacon',
			{ ServerURL: `http://localhost:${ULTRAVISOR_PORT}`, Name: MAPPER_NAME, Password: '', MaxConcurrent: 5, StagingPath: libOS.tmpdir() });
		tmpFable.serviceManager.addServiceType('DataMapperBeaconProvider', libDataMapperBeaconProvider);
		let tmpProvider = tmpFable.serviceManager.instantiateServiceProvider('DataMapperBeaconProvider');
		tmpProvider.configureClient(`http://localhost:${ULTRAVISOR_PORT}`);
		tmpProvider.registerCapabilities(_MapperBeacon);
		_MapperBeacon.enable(() => {});
		let tmpChecks = 0;
		let fPoll = () =>
		{
			tmpChecks++;
			if (beaconID(MAPPER_NAME))
			{
				return fResolve();
			}
			if (tmpChecks > 40)
			{
				return fReject(new Error('mapper beacon did not register within 20s'));
			}
			setTimeout(fPoll, 500);
		};
		setTimeout(fPoll, 500);
	});
}

/**
 * Compile a PassthroughClone the way the bridge does, save it, run it.
 *
 * @param {string} pHash - operation hash
 * @param {object} pGUIDKey - OperationConfiguration.GUIDKey
 * @return {Promise<object>} the final manifest
 */
async function runClone(pHash, pGUIDKey)
{
	let tmpOperationConfig =
	{
		OperationType: 'PassthroughClone', Hash: pHash, Name: pHash,
		SourceBeaconName: 'source-beacon', SourceConnectionHash: 'smoke-source', SourceEntity: 'Book',
		TargetBeaconName: 'target-beacon', TargetConnectionHash: 'smoke-target', TargetTable: 'BookMirror',
		OperationConfiguration: { Entity: 'BookMirror', GUIDKey: pGUIDKey, SortField: 'ISBN,Edition', BatchSize: 3 }
	};
	let tmpBridge = Object.create(libConnectionBridge.prototype);
	let tmpValidation = tmpBridge._validateOperationConfiguration(tmpOperationConfig);
	if (tmpValidation)
	{
		throw tmpValidation;
	}
	let tmpOperation = tmpBridge._compileCloneToOperation(tmpOperationConfig);
	tmpOperation.Hash = pHash;
	for (const tmpNode of tmpOperation.Graph.Nodes)
	{
		if (tmpNode.Data && tmpNode.Data.AffinityKey)
		{
			tmpNode.Data.AffinityKey = MAPPER_NAME;
		}
	}
	await request(ULTRAVISOR_PORT, 'POST', '/Operation', tmpOperation);
	let tmpTrigger = await request(ULTRAVISOR_PORT, 'POST', `/Operation/${pHash}/Trigger`, {});
	let tmpRunHash = tmpTrigger.RunHash || tmpTrigger.Hash;
	if (!tmpRunHash)
	{
		throw new Error(`no run hash from trigger: ${JSON.stringify(tmpTrigger).substring(0, 300)}`);
	}
	for (let i = 0; i < 120; i++)
	{
		await new Promise((fResolve) => setTimeout(fResolve, 500));
		let tmpRun = await request(ULTRAVISOR_PORT, 'GET', `/Manifest/${tmpRunHash}`);
		if ([ 'Complete', 'Error', 'Failed', 'Stalled', 'Abandoned', 'Cancelled' ].includes(tmpRun.Status))
		{
			return tmpRun;
		}
	}
	throw new Error(`run ${tmpRunHash} did not finish within 60s`);
}

/**
 * @param {string} pTargetPath - target SQLite file
 * @return {Array<object>} BookMirror rows
 */
function readTarget(pTargetPath)
{
	let tmpDatabase = new libSQLite(pTargetPath, { readOnly: true });
	let tmpRows = tmpDatabase.prepare('SELECT IDBookMirror, GUIDBookMirror, ISBN, Edition, Title, Shelf, Deleted FROM BookMirror ORDER BY IDBookMirror').all();
	tmpDatabase.close();
	return tmpRows;
}

/**
 * @param {object} pRun - manifest
 * @return {string} a one-line account of the run's errors
 */
function describeRun(pRun)
{
	let tmpErrors = (pRun.Errors || []).map((pError) => pError.Message).join(' | ');
	return `status ${pRun.Status}${tmpErrors ? '; ' + tmpErrors : ''}`;
}

(async function main()
{
	let tmpDirectory = libFs.mkdtempSync(libPath.join(libOS.tmpdir(), 'smoke-guidkey-'));
	let tmpExitCode = 1;
	try
	{
		console.log('PassthroughClone + GUIDKey through a real mesh');
		let tmpPaths = seedDatabases(tmpDirectory);
		await startUltravisor();
		await startDataBeacon('Source', SOURCE_BEACON_PORT, libPath.join(tmpDirectory, 'source-beacon.sqlite'));
		await startDataBeacon('Target', TARGET_BEACON_PORT, libPath.join(tmpDirectory, 'target-beacon.sqlite'));
		await exposeTable(SOURCE_BEACON_PORT, 'Smoke-Source', tmpPaths.SourcePath, 'Book');
		await exposeTable(TARGET_BEACON_PORT, 'Smoke-Target', tmpPaths.TargetPath, 'BookMirror');
		await request(SOURCE_BEACON_PORT, 'POST', '/beacon/ultravisor/connect', { ServerURL: `http://localhost:${ULTRAVISOR_PORT}`, Name: 'source-beacon', MaxConcurrent: 3 });
		await request(TARGET_BEACON_PORT, 'POST', '/beacon/ultravisor/connect', { ServerURL: `http://localhost:${ULTRAVISOR_PORT}`, Name: 'target-beacon', MaxConcurrent: 3 });
		await startMapperBeacon();
		pinAffinity();
		await request(ULTRAVISOR_PORT, 'POST', '/1.0/Authenticate', { UserName: 'retold', Password: '' });

		let tmpSourceRead = await request(SOURCE_BEACON_PORT, 'GET', '/1.0/smoke-source/Books/0/100');
		check('the source endpoint serves the keyless table', Array.isArray(tmpSourceRead) && (tmpSourceRead.length === SOURCE_ROWS.length), JSON.stringify(tmpSourceRead).substring(0, 200));

		const fExpected = libKeyHashGUID.compileKeyHashGUID(GUID_KEY);
		let tmpExpectedGUIDs = SOURCE_ROWS.map((pRow) => fExpected({ ISBN: pRow[0], Edition: pRow[1] })).sort();

		// ── First run ────────────────────────────────────────────
		let tmpFirst = await runClone('smoke-guidkey-1', GUID_KEY);
		check('first run completes', tmpFirst.Status === 'Complete', describeRun(tmpFirst));
		let tmpAfterFirst = readTarget(tmpPaths.TargetPath);
		check(`every source row lands once (${tmpAfterFirst.length} of ${SOURCE_ROWS.length})`, tmpAfterFirst.length === SOURCE_ROWS.length);
		check('each GUID is the one the hash rule predicts', JSON.stringify(tmpAfterFirst.map((pRow) => pRow.GUIDBookMirror).sort()) === JSON.stringify(tmpExpectedGUIDs));
		check('data values arrive untrimmed', tmpAfterFirst.some((pRow) => pRow.Shelf === 'SF/A-1  ') && tmpAfterFirst.some((pRow) => pRow.ISBN === 'pad   ') && tmpAfterFirst.some((pRow) => pRow.ISBN === '  lead'));

		// ── Edit a non-key value and run again ───────────────────
		let tmpSource = new libSQLite(tmpPaths.SourcePath);
		tmpSource.prepare("UPDATE Book SET Title = 'Dune (revised)' WHERE ISBN = '0-441-17271-7' AND Edition = 3").run();
		tmpSource.close();
		let tmpSecond = await runClone('smoke-guidkey-2', GUID_KEY);
		check('second run completes', tmpSecond.Status === 'Complete', describeRun(tmpSecond));
		let tmpAfterSecond = readTarget(tmpPaths.TargetPath);
		check(`a re-run adds no rows (${tmpAfterSecond.length})`, tmpAfterSecond.length === SOURCE_ROWS.length);
		check('a re-run keeps every row\'s ID', JSON.stringify(tmpAfterSecond.map((pRow) => [ pRow.IDBookMirror, pRow.GUIDBookMirror ])) === JSON.stringify(tmpAfterFirst.map((pRow) => [ pRow.IDBookMirror, pRow.GUIDBookMirror ])));
		check('the edit is applied in place', tmpAfterSecond.filter((pRow) => pRow.Title === 'Dune (revised)').length === 1);

		// ── A GUIDKey naming a column the source lacks ───────────
		let tmpBad = await runClone('smoke-guidkey-bad', { Columns: [ 'ISBN', 'Editon' ], Prefix: 'BK_' });
		check(`a misspelled key column fails the run (${tmpBad.Status})`, [ 'Error', 'Failed' ].includes(tmpBad.Status), describeRun(tmpBad));
		check('the failed run names the missing column', /key column \[Editon\] is absent/.test(JSON.stringify(tmpBad)), describeRun(tmpBad));
		check('the failed run writes nothing', readTarget(tmpPaths.TargetPath).length === SOURCE_ROWS.length);

		tmpExitCode = (_Fail === 0) ? 0 : 1;
	}
	catch (pError)
	{
		console.log(`  [fail] the smoke could not run: ${pError.stack || pError.message}`);
		tmpExitCode = 1;
	}
	console.log(`\n${_Pass} ok, ${_Fail} failed`);
	try
	{
		if (_MapperBeacon)
		{
			_MapperBeacon.disable(() => {});
		}
		libFs.rmSync(tmpDirectory, { recursive: true, force: true });
	}
	catch (pError)
	{
		console.log(`  cleanup: ${pError.message}`);
	}
	setTimeout(() => process.exit(tmpExitCode), 500);
})();
