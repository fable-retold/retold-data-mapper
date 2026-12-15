/**
 * Retold Data Mapper — key-hash GUID Suite
 *
 * A key-hash GUID is only useful if it never moves for the same source row and
 * never collides for two different ones. These pin the rule byte for byte
 * (expected digests were computed outside node, with `printf '%s' … | sha256sum`),
 * the escaping that keeps the separator unambiguous, the whitespace rule, and
 * every input the rule must refuse rather than hash unstably.
 */
const libAssert = require('assert');
const libKeyHashGUID = require('../source/services/DataMapper-KeyHashGUID.js');

const compile = libKeyHashGUID.compileKeyHashGUID;

suite('Key-hash GUID', function ()
{
	suite('the pinned rule', function ()
	{
		test('a string + number key hashes to the expected digest', function ()
		{
			const fGUID = compile({ Columns: [ 'ISBN', 'Edition' ] });
			libAssert.strictEqual(fGUID({ ISBN: '0-441-17271-7', Edition: 2, Title: 'ignored' }), '4592f9a920ddd64d782a440fb2fe5339');
		});

		test('trimming, dates, escaping and an empty part all land in the expected digest', function ()
		{
			const fGUID = compile({ Columns: [ 'Author', 'Title', 'Published', 'Promo', 'Series' ] });
			const tmpRecord = { Author: 'Herbert, Frank   ', Title: 'Dune', Published: new Date(Date.UTC(1965, 7, 1)), Promo: '% off|sale', Series: null };
			libAssert.strictEqual(libKeyHashGUID.getKeyHashTuple({ Columns: [ 'Author', 'Title', 'Published', 'Promo', 'Series' ] }, tmpRecord), 'Herbert, Frank|Dune|1965-08-01T00:00:00.000Z|%25 off%7Csale|');
			libAssert.strictEqual(fGUID(tmpRecord), '7772d705be638455388da55cebdd0148');
		});

		test('the prefix is literal and Length truncates the digest', function ()
		{
			const fGUID = compile({ Columns: [ 'ISBN', 'Edition' ], Prefix: 'BK_', Length: 16 });
			libAssert.strictEqual(fGUID({ ISBN: '0-441-17271-7', Edition: 2 }), 'BK_4592f9a920ddd64d');
		});

		test('an explicit rule name gives the same GUID as the default', function ()
		{
			const tmpRecord = { ISBN: '0-441-17271-7', Edition: 2 };
			libAssert.strictEqual(compile({ Columns: [ 'ISBN', 'Edition' ], Rule: 'sha256-rtrim-v1' })(tmpRecord), compile({ Columns: [ 'ISBN', 'Edition' ] })(tmpRecord));
		});

		test('the GUID is URL-safe and fixed-length whatever the key holds', function ()
		{
			const fGUID = compile({ Columns: [ 'Shelf', 'Code' ], Prefix: 'S_' });
			for (const tmpCode of [ 'a/b', '#1', '50%', 'x|y', 'm~n', 'c:\\d', 'q?', 'nul\u0000byte', 'é', 'x'.repeat(4000) ])
			{
				libAssert.match(fGUID({ Shelf: 'A', Code: tmpCode }), /^S_[0-9a-f]{32}$/);
			}
		});
	});

	suite('different keys never share a GUID', function ()
	{
		const fGUID = compile({ Columns: [ 'A', 'B' ] });
		const fDistinct = (pLeft, pRight) => libAssert.notStrictEqual(fGUID(pLeft), fGUID(pRight));

		test('the separator moving between columns', function ()
		{
			fDistinct({ A: 'a|b', B: 'c' }, { A: 'a', B: 'b|c' });
		});

		test('an escaped separator against its literal escape text', function ()
		{
			fDistinct({ A: 'a|b', B: '' }, { A: 'a%7Cb', B: '' });
		});

		test('a literal percent against an escape sequence', function ()
		{
			fDistinct({ A: '%25', B: '' }, { A: '%', B: '' });
		});

		test('leading spaces are significant', function ()
		{
			fDistinct({ A: ' x', B: '' }, { A: 'x', B: '' });
		});

		test('a control character is significant', function ()
		{
			fDistinct({ A: 'a\u0000b', B: '' }, { A: 'ab', B: '' });
		});

		test('column order is significant', function ()
		{
			libAssert.notStrictEqual(compile({ Columns: [ 'A', 'B' ] })({ A: '1', B: '2' }), compile({ Columns: [ 'B', 'A' ] })({ A: '1', B: '2' }));
		});
	});

	suite('values that are the same key share a GUID', function ()
	{
		const fGUID = compile({ Columns: [ 'A', 'B' ] });
		const fSame = (pLeft, pRight) => libAssert.strictEqual(fGUID(pLeft), fGUID(pRight));

		test('trailing spaces (fixed-width padding) are ignored', function ()
		{
			fSame({ A: 'x   ', B: 'y' }, { A: 'x', B: 'y' });
		});

		test('null, undefined and the empty string are one empty part', function ()
		{
			fSame({ A: null, B: 'y' }, { A: '', B: 'y' });
			fSame({ A: undefined, B: 'y' }, { A: '', B: 'y' });
		});

		test('columns outside the key do not affect the GUID', function ()
		{
			fSame({ A: 'x', B: 'y', Price: 1 }, { A: 'x', B: 'y', Price: 2 });
		});

		test('a number and its decimal text hash alike', function ()
		{
			fSame({ A: 12.5, B: 7 }, { A: '12.5', B: '7' });
		});
	});

	suite('keys the rule refuses rather than hash unstably', function ()
	{
		const fGUID = compile({ Columns: [ 'A', 'B' ] });

		test('an absent key column (likely a misspelled column name)', function ()
		{
			libAssert.throws(() => fGUID({ A: 'x' }), /key column \[B\] is absent/);
		});

		test('an integer beyond 2^53 delivered as a number', function ()
		{
			libAssert.throws(() => fGUID({ A: 'x', B: 123456789012345678 }), /key column \[B\]: an integer beyond 2\^53/);
		});

		test('the same large integer delivered as a string is fine', function ()
		{
			libAssert.match(fGUID({ A: 'x', B: '123456789012345678' }), /^[0-9a-f]{32}$/);
		});

		test('non-finite numbers, invalid dates, objects and arrays', function ()
		{
			for (const tmpValue of [ NaN, Infinity, new Date('not a date'), { a: 1 }, [ 1 ] ])
			{
				libAssert.throws(() => fGUID({ A: 'x', B: tmpValue }), /key column \[B\]/);
			}
		});

		test('a missing record', function ()
		{
			libAssert.throws(() => fGUID(null), /absent/);
		});
	});

	suite('configuration', function ()
	{
		const validate = libKeyHashGUID.validateKeyHashGUIDConfig;

		test('a minimal configuration is valid', function ()
		{
			libAssert.strictEqual(validate({ Columns: [ 'ISBN' ] }), null);
		});

		test('each invalid shape is named', function ()
		{
			const CASES =
			[
				[ null, /must be an object/ ],
				[ [ 'ISBN' ], /must be an object/ ],
				[ {}, /Columns must be a non-empty array/ ],
				[ { Columns: [] }, /Columns must be a non-empty array/ ],
				[ { Columns: [ 'ISBN', '' ] }, /Columns\[1\]/ ],
				[ { Columns: [ 'ISBN', 'ISBN' ] }, /more than once/ ],
				[ { Columns: [ 'ISBN' ], Prefix: 7 }, /Prefix must be a string/ ],
				[ { Columns: [ 'ISBN' ], Rule: 'md5' }, /not a known rule/ ],
				[ { Columns: [ 'ISBN' ], Length: 8 }, /Length must be/ ],
				[ { Columns: [ 'ISBN' ], Length: 65 }, /Length must be/ ],
				[ { Columns: [ 'ISBN' ], Length: 20.5 }, /Length must be/ ]
			];
			for (const [ tmpConfig, tmpExpected ] of CASES)
			{
				libAssert.match(validate(tmpConfig).message, tmpExpected);
				libAssert.throws(() => compile(tmpConfig), tmpExpected);
			}
		});

		test('the compiled resolver is not affected by later changes to the configuration object', function ()
		{
			const tmpConfig = { Columns: [ 'ISBN', 'Edition' ] };
			const fGUID = compile(tmpConfig);
			tmpConfig.Columns.reverse();
			libAssert.strictEqual(fGUID({ ISBN: '0-441-17271-7', Edition: 2 }), '4592f9a920ddd64d782a440fb2fe5339');
		});
	});
});
