/**
 * Retold Data Mapper — sync paging for CloneStream
 *
 * Pure helpers behind the CloneStream options that keep a mirror in step with
 * a source that changes while it is read:
 *
 * - Paging 'Keyset' reads in key order by seeking past the last key read,
 *   instead of skipping OFFSET rows. A row inserted or deleted behind the
 *   cursor no longer shifts the pages after it, so a row that exists for the
 *   whole pass is read exactly once.
 * - ChangeColumn names a source column (or pseudo-column) that only grows when
 *   a row changes. Its maximum, read before a pass, is a change token: a later
 *   pass filtered to ChangeColumn > token reads every row changed since.
 * - Sweep removes target rows the full pass did not stamp, which are the rows
 *   no longer in the source.
 *
 * Filter strings use the meadow filter grammar (FBV~Column~Operator~Value).
 */

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PAGING_MODES = [ 'Offset', 'Keyset' ];

/**
 * Encode one value for a meadow filter stanza in a URL path.
 *
 * The filter grammar splits on '~' before decoding, so a value containing one
 * cannot be carried; that is an error rather than a silently wrong filter.
 *
 * @param {any} pValue - a key or token value as read from the source
 * @param {string} pColumn - the column it belongs to, for the message
 * @return {string} the URL-encoded value
 */
function encodeFilterValue(pValue, pColumn)
{
	if ((pValue === null) || (pValue === undefined))
	{
		throw new Error(`keyset paging needs a value in ${pColumn} on every row, and one row has none.`);
	}
	let tmpValue = (pValue instanceof Date) ? pValue.toISOString() : String(pValue);
	if (tmpValue.indexOf('~') > -1)
	{
		throw new Error(`a value in ${pColumn} contains "~", which a filter cannot carry; use Paging "Offset" for this table.`);
	}
	return encodeURIComponent(tmpValue);
}

/**
 * The filter that selects rows after pLastRecord in the order of pKeyColumns.
 *
 * For keys k1..kn and the last values v1..vn it emits
 *   k1 >= v1 AND ( k1 > v1 OR ( k1 = v1 AND ( k2 > v2 OR ( ... kn > vn ) ) ) )
 * The leading k1 >= v1 lets the source seek an index on the key instead of
 * scanning from its start. Ordering must be by the same columns, ascending.
 *
 * @param {Array<string>} pKeyColumns - the key columns, in sort order
 * @param {object} pLastRecord - the last source record read
 * @return {string} the filter, without a leading or trailing '~'
 */
function buildKeysetFilter(pKeyColumns, pLastRecord)
{
	let tmpValues = pKeyColumns.map((pColumn) => encodeFilterValue(pLastRecord[pColumn], pColumn));
	let fAfter = (pIndex) =>
	{
		let tmpColumn = pKeyColumns[pIndex];
		if (pIndex === pKeyColumns.length - 1)
		{
			return `FBV~${tmpColumn}~GT~${tmpValues[pIndex]}`;
		}
		return `FBV~${tmpColumn}~GT~${tmpValues[pIndex]}~FOPOR~0~(~0~FBV~${tmpColumn}~EQ~${tmpValues[pIndex]}~FOP~0~(~0~${fAfter(pIndex + 1)}~FCP~0~)~0~FCP~0~)~0`;
	};
	if (pKeyColumns.length === 1)
	{
		return fAfter(0);
	}
	return `FBV~${pKeyColumns[0]}~GE~${tmpValues[0]}~FOP~0~(~0~${fAfter(0)}~FCP~0~)~0`;
}

/**
 * The filter that selects rows changed after a change token.
 *
 * @param {string} pChangeColumn - the change column
 * @param {string|number} pToken - the token a previous pass reported
 * @return {string} the filter stanza
 */
function buildChangedSinceFilter(pChangeColumn, pToken)
{
	return `FBV~${pChangeColumn}~GT~${encodeFilterValue(pToken, pChangeColumn)}`;
}

/**
 * The filter that selects target rows a pass did not stamp, including rows
 * with no stamp at all.
 *
 * @param {string} pStampColumn - the run stamp column
 * @param {string} pStamp - this run's stamp
 * @return {string} the filter
 */
function buildUnstampedFilter(pStampColumn, pStamp)
{
	return `FOP~0~(~0~FBV~${pStampColumn}~NE~${encodeFilterValue(pStamp, pStampColumn)}~FBVOR~${pStampColumn}~IN~0~FCP~0~)~0`;
}

/**
 * Join filter fragments with the stanza separator, skipping empty ones.
 *
 * @param {...string} pParts - filter fragments
 * @return {string} the joined filter
 */
function joinFilters(...pParts)
{
	return pParts.filter((pPart) => (typeof (pPart) === 'string') && (pPart.length > 0)).join('~');
}

/**
 * Check the sync options on a CloneStream OperationConfiguration.
 *
 * @param {object} pConfig - the OperationConfiguration
 * @param {string} pSortField - the SortField the clone will use
 * @return {Error|null} what is wrong, or null
 */
function validateSyncConfig(pConfig, pSortField)
{
	let tmpConfig = pConfig || {};
	let tmpPaging = (tmpConfig.Paging === undefined) ? 'Offset' : tmpConfig.Paging;
	if (PAGING_MODES.indexOf(tmpPaging) < 0)
	{
		return new Error(`Paging must be one of ${PAGING_MODES.join(' | ')} (got ${JSON.stringify(tmpConfig.Paging)}).`);
	}
	if ((tmpPaging === 'Keyset') && !pSortField)
	{
		return new Error('Paging "Keyset" needs SortField to name the key columns.');
	}
	if ((tmpConfig.ChangeColumn !== undefined) && !IDENTIFIER_RE.test(String(tmpConfig.ChangeColumn)))
	{
		return new Error(`ChangeColumn must be a simple column name (got ${JSON.stringify(tmpConfig.ChangeColumn)}).`);
	}
	if ((tmpConfig.OmitColumns !== undefined) && !(Array.isArray(tmpConfig.OmitColumns) && tmpConfig.OmitColumns.every((pColumn) => IDENTIFIER_RE.test(String(pColumn)))))
	{
		return new Error(`OmitColumns must be a list of simple column names (got ${JSON.stringify(tmpConfig.OmitColumns)}).`);
	}
	if (tmpConfig.Sweep === true)
	{
		if (tmpPaging !== 'Keyset')
		{
			return new Error('Sweep needs Paging "Keyset": offset paging can miss a live row, and the sweep would remove it.');
		}
		if (!tmpConfig.RunStamp)
		{
			return new Error('Sweep needs RunStamp: it removes the rows a full pass did not stamp.');
		}
		if (tmpConfig.FilterExpression)
		{
			return new Error('Sweep does not combine with a FilterExpression: the pass reads only the filtered rows, so the sweep would remove every row outside the filter.');
		}
	}
	else if ((tmpConfig.Sweep !== undefined) && (tmpConfig.Sweep !== false))
	{
		return new Error(`Sweep must be true or false (got ${JSON.stringify(tmpConfig.Sweep)}).`);
	}
	if ((tmpConfig.SweepLimitPercent !== undefined) && !((Number(tmpConfig.SweepLimitPercent) >= 0) && (Number(tmpConfig.SweepLimitPercent) <= 100)))
	{
		return new Error(`SweepLimitPercent must be between 0 and 100 (got ${JSON.stringify(tmpConfig.SweepLimitPercent)}).`);
	}
	if ((parseInt(tmpConfig.ChunkSize, 10) || 0) > 0)
	{
		if ((tmpPaging === 'Keyset') || tmpConfig.ChangeColumn || tmpConfig.Sweep)
		{
			return new Error('Paging "Keyset", ChangeColumn and Sweep do not combine with ChunkSize.');
		}
	}
	return null;
}

/**
 * How many rows a sweep may remove: SweepLimitPercent of the rows the full
 * pass wrote (default 5%), and never fewer than 50. A larger sweep means the
 * pass most likely read a partial source, so it is refused.
 *
 * @param {object} pConfig - the OperationConfiguration
 * @param {number} pWritten - rows the full pass wrote
 * @return {number} the most rows the sweep may remove
 */
function getSweepLimit(pConfig, pWritten)
{
	let tmpPercent = ((pConfig || {}).SweepLimitPercent !== undefined) ? Number(pConfig.SweepLimitPercent) : 5;
	return Math.max(50, Math.floor((pWritten * tmpPercent) / 100));
}

/**
 * Does a per-row upsert error say the row collided with an existing key?
 *
 * @param {string} pMessage - the row's error message
 * @return {boolean} true for a unique or duplicate key violation
 */
function isDuplicateKeyError(pMessage)
{
	return /duplicate key|unique constraint|UNIQUE constraint failed|Duplicate entry|ORA-00001/i.test(String(pMessage || ''));
}

/**
 * A run parameter resolved from the trigger, or '' when the trigger did not
 * supply one (the template is left unresolved).
 *
 * @param {any} pValue - the resolved setting
 * @return {string} the value, or ''
 */
function sanitizeRunParameter(pValue)
{
	if ((typeof (pValue) === 'number') && isFinite(pValue))
	{
		return String(pValue);
	}
	if ((typeof (pValue) !== 'string') || (pValue.length < 1) || (pValue.indexOf('{~') > -1))
	{
		return '';
	}
	return pValue;
}

module.exports =
{
	PAGING_MODES,
	encodeFilterValue,
	buildKeysetFilter,
	buildChangedSinceFilter,
	buildUnstampedFilter,
	joinFilters,
	validateSyncConfig,
	getSweepLimit,
	isDuplicateKeyError,
	sanitizeRunParameter
};
