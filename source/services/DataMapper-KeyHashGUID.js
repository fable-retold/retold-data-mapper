/**
 * Retold Data Mapper — key-hash GUIDs
 *
 * Derives a destination GUID from a record's natural key columns by hashing a
 * canonical, escaped form of the key tuple. Use it when the source key is
 * composite, long, or full of characters that are unsafe in a meadow address
 * (`/`, `#`, `%`, `|`, `~`, control characters), where a `GUIDTemplate`
 * composite would be unreadable and unbounded in length.
 *
 * The GUID is stable for as long as the source delivers the same key values in
 * the same representation. Each rule is versioned: a rule is never changed in
 * place, so changing how a key canonicalizes means adding a new rule name.
 *
 * @license MIT
 */
const libCrypto = require('crypto');

/**
 * @typedef {object} KeyHashGUIDConfig
 * @property {Array<string>} Columns - The key columns, in key order. Every record must carry every one of them (a null value is allowed, an absent property is not).
 * @property {string} [Prefix] - Literal text placed before the hash (default '').
 * @property {string} [Rule] - The canonicalization + hash rule (default 'sha256-rtrim-v1').
 * @property {number} [Length] - Hex characters of the digest to keep, 16..64 (default 32).
 */

/**
 * @callback KeyHashGUIDResolver
 * @param {object} pRecord - The source record.
 * @return {string} The GUID.
 */

const DEFAULT_RULE = 'sha256-rtrim-v1';
const DEFAULT_LENGTH = 32;
const MIN_LENGTH = 16;
const MAX_LENGTH = 64;
const TOKEN_SEPARATOR = '|';

/**
 * Canonical text for one key value under `sha256-rtrim-v1`.
 *
 * - null / undefined → '' (a NULL key part and an empty string hash the same).
 * - string → trailing ASCII spaces removed; leading spaces and every other character kept.
 * - number → its JavaScript decimal text; an integer beyond 2^53 is refused, because it has already lost precision and would hash unstably.
 * - boolean → 'true' / 'false'.
 * - Date → ISO-8601 in UTC.
 *
 * @param {*} pValue - One key column's value.
 * @return {string} The canonical text.
 * @throws {Error} For a value that has no stable canonical form.
 */
function canonicalizeKeyValueRTrimV1(pValue)
{
	if ((pValue === null) || (pValue === undefined))
	{
		return '';
	}
	switch (typeof pValue)
	{
		case 'string':
			return pValue.replace(/ +$/, '');
		case 'number':
			if (!Number.isFinite(pValue))
			{
				throw new Error(`a non-finite number (${pValue}) has no stable key form`);
			}
			if (Number.isInteger(pValue) && !Number.isSafeInteger(pValue))
			{
				throw new Error('an integer beyond 2^53 arrived as a number, so its precision is already lost; deliver it as a string');
			}
			return String(pValue);
		case 'boolean':
			return pValue ? 'true' : 'false';
		default:
			break;
	}
	if (pValue instanceof Date)
	{
		if (Number.isNaN(pValue.getTime()))
		{
			throw new Error('an invalid Date has no stable key form');
		}
		return pValue.toISOString();
	}
	throw new Error(`a value of type ${Array.isArray(pValue) ? 'array' : typeof pValue} has no stable key form`);
}

/**
 * Escape a canonical token so the separator stays unambiguous.
 * `%` first, so an escaped `|` can't be confused with a literal `%7C`.
 *
 * @param {string} pToken - Canonical text for one key value.
 * @return {string} The escaped token.
 */
function escapeKeyToken(pToken)
{
	return pToken.replace(/%/g, '%25').replace(/\|/g, '%7C');
}

const RULES =
{
	'sha256-rtrim-v1':
	{
		Canonicalize: canonicalizeKeyValueRTrimV1,
		Algorithm: 'sha256'
	}
};

/**
 * Check a key-hash GUID configuration.
 *
 * @param {KeyHashGUIDConfig} pConfig - The configuration.
 * @return {Error|null} What is wrong with it, or null.
 */
function validateKeyHashGUIDConfig(pConfig)
{
	if (!pConfig || (typeof pConfig !== 'object') || Array.isArray(pConfig))
	{
		return new Error('GUIDKey must be an object: { Columns: [ ... ], Prefix?, Rule?, Length? }.');
	}
	if (!Array.isArray(pConfig.Columns) || (pConfig.Columns.length === 0))
	{
		return new Error('GUIDKey.Columns must be a non-empty array of key column names.');
	}
	let tmpSeen = {};
	for (let i = 0; i < pConfig.Columns.length; i++)
	{
		let tmpColumn = pConfig.Columns[i];
		if ((typeof tmpColumn !== 'string') || (tmpColumn.length === 0))
		{
			return new Error(`GUIDKey.Columns[${i}] must be a non-empty column name.`);
		}
		if (tmpSeen[tmpColumn])
		{
			return new Error(`GUIDKey.Columns lists [${tmpColumn}] more than once.`);
		}
		tmpSeen[tmpColumn] = true;
	}
	if ((pConfig.Prefix !== undefined) && (typeof pConfig.Prefix !== 'string'))
	{
		return new Error('GUIDKey.Prefix must be a string.');
	}
	if ((pConfig.Rule !== undefined) && !Object.prototype.hasOwnProperty.call(RULES, pConfig.Rule))
	{
		return new Error(`GUIDKey.Rule [${pConfig.Rule}] is not a known rule (known: ${Object.keys(RULES).join(', ')}).`);
	}
	if ((pConfig.Length !== undefined)
		&& (!Number.isInteger(pConfig.Length) || (pConfig.Length < MIN_LENGTH) || (pConfig.Length > MAX_LENGTH)))
	{
		return new Error(`GUIDKey.Length must be an integer from ${MIN_LENGTH} to ${MAX_LENGTH}.`);
	}
	return null;
}

/**
 * The canonical, escaped key tuple a record hashes to. Exposed so a caller can
 * reproduce or audit a GUID outside the mapper.
 *
 * @param {KeyHashGUIDConfig} pConfig - A configuration that passed validateKeyHashGUIDConfig.
 * @param {object} pRecord - The source record.
 * @return {string} The tuple text that is hashed.
 * @throws {Error} When a key column is absent from the record or its value has no stable form.
 */
function getKeyHashTuple(pConfig, pRecord)
{
	let tmpRule = RULES[pConfig.Rule || DEFAULT_RULE];
	let tmpTokens = new Array(pConfig.Columns.length);
	for (let i = 0; i < pConfig.Columns.length; i++)
	{
		let tmpColumn = pConfig.Columns[i];
		if (!pRecord || !Object.prototype.hasOwnProperty.call(pRecord, tmpColumn))
		{
			throw new Error(`key column [${tmpColumn}] is absent from the record`);
		}
		let tmpCanonical;
		try
		{
			tmpCanonical = tmpRule.Canonicalize(pRecord[tmpColumn]);
		}
		catch (pError)
		{
			throw new Error(`key column [${tmpColumn}]: ${pError.message}`);
		}
		tmpTokens[i] = escapeKeyToken(tmpCanonical);
	}
	return tmpTokens.join(TOKEN_SEPARATOR);
}

/**
 * Compile a configuration into a per-record GUID resolver.
 *
 * @param {KeyHashGUIDConfig} pConfig - The configuration.
 * @return {KeyHashGUIDResolver} The resolver; it throws for a record whose key can't be hashed stably.
 * @throws {Error} When the configuration is invalid.
 */
function compileKeyHashGUID(pConfig)
{
	let tmpError = validateKeyHashGUIDConfig(pConfig);
	if (tmpError)
	{
		throw tmpError;
	}
	let tmpConfig =
	{
		Columns: pConfig.Columns.slice(),
		Prefix: pConfig.Prefix || '',
		Rule: pConfig.Rule || DEFAULT_RULE,
		Length: pConfig.Length || DEFAULT_LENGTH
	};
	let tmpAlgorithm = RULES[tmpConfig.Rule].Algorithm;
	return (pRecord) =>
	{
		let tmpTuple = getKeyHashTuple(tmpConfig, pRecord);
		let tmpDigest = libCrypto.createHash(tmpAlgorithm).update(tmpTuple, 'utf8').digest('hex');
		return tmpConfig.Prefix + tmpDigest.substring(0, tmpConfig.Length);
	};
}

module.exports =
{
	compileKeyHashGUID: compileKeyHashGUID,
	validateKeyHashGUIDConfig: validateKeyHashGUIDConfig,
	getKeyHashTuple: getKeyHashTuple,
	escapeKeyToken: escapeKeyToken,
	canonicalizeKeyValueRTrimV1: canonicalizeKeyValueRTrimV1,
	RULES: RULES,
	DEFAULT_RULE: DEFAULT_RULE,
	DEFAULT_LENGTH: DEFAULT_LENGTH
};
