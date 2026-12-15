/* eslint brace-style: ["error", "allman"] */
/**
 * Run stamp for a streaming clone.
 *
 * Every row a CloneStream run writes carries the run's identifier in one target
 * column. At the end of the run the target is counted for that identifier: when
 * fewer rows carry it than the run wrote, two or more source records resolved
 * to the same GUID and the later ones overwrote the earlier. The check needs no
 * memory of the GUIDs seen, so it holds for a source of any size.
 *
 * The same column tells a later pass which rows the latest complete run did not
 * touch.
 *
 * OperationConfiguration.RunStamp: { Column, OnCollision? }
 *   Column       target column that receives the stamp
 *   OnCollision  'Fail' (default): the run fails, naming the count;
 *                'Report': the run succeeds and reports the count
 */

const ON_COLLISION_MODES = [ 'Fail', 'Report' ];
const DEFAULT_ON_COLLISION = 'Fail';
const COLUMN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * @typedef {object} RunStampConfig
 * @property {string} Column - target column that receives the stamp
 * @property {('Fail'|'Report')} [OnCollision] - what a collision does to the run
 */

/**
 * Check a RunStamp configuration.
 *
 * @param {*} pConfig - OperationConfiguration.RunStamp
 *
 * @return {Error|null} the first problem found, or null when valid
 */
function validateRunStampConfig(pConfig)
{
	if (!pConfig || (typeof pConfig !== 'object') || Array.isArray(pConfig))
	{
		return new Error('RunStamp must be an object: { Column, OnCollision? }.');
	}
	if ((typeof pConfig.Column !== 'string') || !COLUMN_PATTERN.test(pConfig.Column))
	{
		return new Error('RunStamp.Column must be a column name (letters, digits and underscores, not starting with a digit).');
	}
	if ((pConfig.OnCollision !== undefined) && (ON_COLLISION_MODES.indexOf(pConfig.OnCollision) < 0))
	{
		return new Error(`RunStamp.OnCollision must be one of ${ON_COLLISION_MODES.join(', ')}.`);
	}
	return null;
}

/**
 * The stamp for one run: the work item's hash, which is unique per dispatch and
 * survives a retry of the same work item, else the run id.
 *
 * @param {object} pWorkItem - the work item as the beacon received it
 *
 * @return {string} the stamp, or '' when the work item carries no identity
 */
function getRunStampValue(pWorkItem)
{
	let tmpWorkItem = pWorkItem || {};
	let tmpQueueMetadata = tmpWorkItem.QueueMetadata || (tmpWorkItem.Settings && tmpWorkItem.Settings.QueueMetadata) || {};
	return String(tmpWorkItem.WorkItemHash || tmpQueueMetadata.WorkItemHash || tmpWorkItem.RunID || tmpQueueMetadata.RunID || '');
}

/**
 * The meadow-endpoints path that counts a target's rows carrying one stamp.
 *
 * @param {string} pConnectionHash - target connection slug
 * @param {string} pEntity - target entity
 * @param {string} pColumn - stamp column
 * @param {string} pStamp - stamp value
 *
 * @return {string} the Count path
 */
function getStampCountPath(pConnectionHash, pEntity, pColumn, pStamp)
{
	return `/1.0/${pConnectionHash}/${pEntity}s/Count/FilteredTo/FBV~${pColumn}~EQ~${encodeURIComponent(pStamp)}`;
}

/**
 * Judge a run from what it wrote and how many target rows carry its stamp.
 *
 * @param {number} pWritten - records the target accepted
 * @param {number} pStamped - target rows carrying the stamp
 *
 * @return {{ Collapsed: number, Problem: string }} Collapsed records, and a
 *   description of anything that is not a clean result ('' when clean)
 */
function judgeStampCount(pWritten, pStamped)
{
	if (pStamped < pWritten)
	{
		let tmpCollapsed = pWritten - pStamped;
		return { Collapsed: tmpCollapsed, Problem: `${pWritten} records were written but only ${pStamped} rows carry this run's stamp: ${tmpCollapsed} record(s) shared a GUID with another record and overwrote it.` };
	}
	if (pStamped > pWritten)
	{
		return { Collapsed: 0, Problem: `${pStamped} rows carry this run's stamp but the run wrote ${pWritten}; something else wrote under the same stamp.` };
	}
	return { Collapsed: 0, Problem: '' };
}

module.exports =
{
	validateRunStampConfig,
	getRunStampValue,
	getStampCountPath,
	judgeStampCount,
	ON_COLLISION_MODES,
	DEFAULT_ON_COLLISION
};
