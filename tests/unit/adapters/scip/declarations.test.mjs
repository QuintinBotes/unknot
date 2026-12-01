import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { declarationMatcher } from '../../../../adapters/semantic/scip/declarations.mjs';
import { mkTmp } from '../../../helpers/tmp.mjs';

test('C# declarations match the symbols scip-dotnet writes (#432)', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-scip-declarations-'));
  writeFileSync(join(dir, 'a.cs'), `namespace Shop.Orders.Core;

public static class Codes { public const string Name = "x"; public static void Run() {} }
public sealed class Table<T> { public Table() {} public class Row { } }
public enum Kind
{
    [Obsolete("a, b")]
    Open = 1 << 2,
    Closed,
}
`);
  const matches = declarationMatcher(dir, 'a.cs', [{ kind: 'node', type: 'module', attrs: { language: 'csharp' } }]);
  const symbol = (rest) => `scip-dotnet nuget . . ${rest}`;
  // scip-dotnet: the innermost namespace segment only, and no arity. Others write both in full.
  for (const s of ['Core/Codes#', 'Core/Codes#Name.', 'Core/Codes#Run().', 'Core/Table#', 'Core/Table#`.ctor`().', 'Core/Table#Row#', 'Core/Kind#Open.', 'Core/Kind#Closed.',
    'Shop/Orders/Core/Codes#', 'Orders/Core/Codes#', 'Shop/Orders/Core/`Table``1`#']) assert.equal(matches(symbol(s)), true, s);
  for (const s of ['Orders/Codes#', 'Other/Codes#', 'Core/Codes#Gone.', 'Core/Kind#Obsolete.', 'Core/Row#']) assert.equal(matches(symbol(s)), false, s);
});
