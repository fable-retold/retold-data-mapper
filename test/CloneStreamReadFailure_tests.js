/**
 * Retold Data Mapper — CloneStream read failure Suite
 *
 * A source page that cannot be read must stop the stream with an error. Read
 * as "no more records", a failed page ends the run as a success that copied
 * nothing (or only the pages before it), and nothing downstream can tell that
 * from a source that really is empty.
 */
const libAssert = require('assert');
const libPict = require('pict');
const libBeaconProvider = require('../source/services/DataMapper-BeaconProvider.js');

const ROWS =
	[
		{ ISBN: '0-441-17271-7', Title: 'Dune' },
		{ ISBN: '0-553-29335-4', Title: 'Foundation' },
		{ ISBN: '0-345-39180-2', Title: 'Hyperion' },
		{ ISBN: '0-553-28368-5', Title: 'Neuromancer' }
	];

/**
 * @typedef {object} ReadFault
 * @property {number} AtOffset - the read offset that misbehaves
 * @property {string} [DispatchError] - fail the dispatch itself with this message
 * @property {number} [Status] - HTTP status of the faulty read
 * @property {*} [Body] - body of the faulty read
 */

/**
 * Drive one CloneStream run against an in-memory source and target.
 *
 * @param {object} pOptions - { Rows, BatchSize, SortField, Fault }
 * @return {Promise<{ error: Error|null, result: object, written: number, reads: Array<string> }>}
 */
function runCloneStream(pOptions)
{
	let tmpOptions = pOptions || {};
	let tmpRows = tmpOptions.Rows || ROWS;
	let tmpBatchSize = tmpOptions.BatchSize || 500;
	let tmpFault = tmpOptions.Fault || null;
	return new Promise((fResolve) =>
	{
		let tmpHandlers = {};
		let tmpFable = new libPict({ Product: 'CloneStreamReadFailureTest', LogStreams: [ { streamtype: 'console', level: 'fatal' } ] });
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

		let tmpCapture = { written: 0, reads: [] };
		tmpProvider._Client = {};
		tmpProvider._dispatch = (pWorkItem, fCallback) =>
		{
			const tmpSettings = pWorkItem.Settings || {};
			const tmpPath = tmpSettings.Path || '';
			if (tmpSettings.Method === 'GET')
			{
				tmpCapture.reads.push(tmpPath);
				const tmpParts = tmpPath.split('/');
				const tmpOffset = parseInt(tmpParts[tmpParts.length - 2], 10);
				if (tmpFault && (tmpFault.AtOffset === tmpOffset))
				{
					if (tmpFault.DispatchError)
					{
						return setImmediate(() => fCallback(new Error(tmpFault.DispatchError)));
					}
					return setImmediate(() => fCallback(null, { Outputs: { Status: tmpFault.Status, Body: tmpFault.Body } }));
				}
				const tmpBody = tmpRows.slice(tmpOffset, tmpOffset + tmpBatchSize);
				return setImmediate(() => fCallback(null, { Outputs: { Status: 200, Body: JSON.stringify(tmpBody) } }));
			}
			const tmpBody = JSON.parse(tmpSettings.Body);
			tmpCapture.written += tmpBody.length;
			return setImmediate(() => fCallback(null,
				{
					Outputs:
					{
						Status: 200, Body: '{}',
						Headers: { 'x-meadow-upsert-succeeded': String(tmpBody.length), 'x-meadow-upsert-errored': '0' }
					}
				}));
		};

		let tmpWorkItem =
			{
				WorkItemHash: 'wi-0001',
				RunID: 'run-0001',
				Settings:
				{
					SourceBeaconName: 'src', SourceConnectionHash: 'src-conn', SourceEntity: 'Book',
					TargetBeaconName: 'tgt', TargetConnectionHash: 'tgt-conn', TargetEntity: 'BookMirror',
					GUIDName: 'GUIDBookMirror', BatchSize: tmpBatchSize, SortField: tmpOptions.SortField || '',
					OperationConfiguration: JSON.stringify({ Entity: 'BookMirror', GUIDKey: { Columns: [ 'ISBN' ], Prefix: 'BK_' } })
				}
			};

		tmpHandlers['DataMapperRecords:CloneStream'].Handler(tmpWorkItem, {},
			(pError, pResult) => fResolve(Object.assign({ error: pError || null, result: pResult }, tmpCapture)),
			() => {});
	});
}

suite('CloneStream read failure', function ()
{
	test('a clean run reads every page and succeeds', async function ()
	{
		const tmpRun = await runCloneStream({ BatchSize: 2 });
		libAssert.strictEqual(tmpRun.error, null);
		libAssert.strictEqual(tmpRun.written, 4);
		libAssert.strictEqual(tmpRun.result.Outputs.Pulled, 4);
	});

	test('an empty source is still a success that writes nothing', async function ()
	{
		const tmpRun = await runCloneStream({ Rows: [] });
		libAssert.strictEqual(tmpRun.error, null);
		libAssert.strictEqual(tmpRun.written, 0);
	});

	test('an error status on the first page fails the run and names the status and offset', async function ()
	{
		const tmpRun = await runCloneStream({ Fault: { AtOffset: 0, Status: 500, Body: '{"Error":"bind failed"}' } });
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.match(tmpRun.error.message, /HTTP 500 at offset 0/);
		libAssert.match(tmpRun.error.message, /bind failed/);
		libAssert.match(tmpRun.error.message, /0 record\(s\) were written before the stop/);
		libAssert.strictEqual(tmpRun.written, 0);
	});

	test('a failed later page fails the run and says how much was written first', async function ()
	{
		const tmpRun = await runCloneStream({ BatchSize: 2, Fault: { AtOffset: 2, Status: 503, Body: '' } });
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.match(tmpRun.error.message, /HTTP 503 at offset 2/);
		libAssert.match(tmpRun.error.message, /2 record\(s\) were written before the stop/);
		libAssert.strictEqual(tmpRun.written, 2);
	});

	test('a dispatch that fails outright fails the run', async function ()
	{
		const tmpRun = await runCloneStream({ Fault: { AtOffset: 0, DispatchError: 'no beacon answered' } });
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.match(tmpRun.error.message, /reading Book at offset 0 failed — no beacon answered/);
	});

	test('an error payload under a 200 fails the run', async function ()
	{
		const tmpRun = await runCloneStream({ Fault: { AtOffset: 0, Status: 200, Body: '{"Error":"session expired"}' } });
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.match(tmpRun.error.message, /^CloneStream: the source answered HTTP 200 with an error payload at offset 0 — .*session expired/);
	});

	test('an unparseable page fails the run', async function ()
	{
		const tmpRun = await runCloneStream({ Fault: { AtOffset: 0, Status: 200, Body: '<html>gateway</html>' } });
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.match(tmpRun.error.message, /^CloneStream: source returned an unparseable body at offset 0/);
	});

	test('a page that is an object rather than an array fails the run', async function ()
	{
		const tmpRun = await runCloneStream({ Fault: { AtOffset: 0, Status: 200, Body: '{"Count":4}' } });
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.match(tmpRun.error.message, /^CloneStream: source returned a body that is not an array of records at offset 0/);
	});

	test('a 404 on the first sorted page still falls back to the unsorted read', async function ()
	{
		const tmpRun = await runCloneStream({ SortField: 'ISBN', Fault: { AtOffset: 0, Status: 404, Body: '{"Error":"no such route"}' } });
		// The fault answers every read at offset 0, so the fallback read also 404s and must fail.
		libAssert.ok(tmpRun.error, 'expected the run to fail');
		libAssert.strictEqual(tmpRun.reads.length, 2);
		libAssert.match(tmpRun.reads[0], /\/FilteredTo\//);
		libAssert.doesNotMatch(tmpRun.reads[1], /\/FilteredTo\//);
		libAssert.match(tmpRun.error.message, /HTTP 404 at offset 0/);
	});
});
