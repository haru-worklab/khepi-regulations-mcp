import { readFileSync } from 'node:fs';
import { activateVersion, importCorpus } from './store.mjs';

try {
  const args = process.argv.slice(2);
  let result;
  if (args[0] === '--activate' && args.length === 3) {
    result = activateVersion(args[1], args[2]);
  } else {
    const update = args[0] === '--update';
    const inputs = update ? args.slice(1) : args;
    if (inputs.length < 3 || inputs.length > 4 || inputs[0].startsWith('--')) {
      throw new Error('사용법: node import.mjs [--update] <색인.json> <원문 폴더> <비공개 데이터 폴더> [이름대응.json]\n복구: node import.mjs --activate <비공개 데이터 폴더> <색인 버전>');
    }
    const [sourceIndex, originalsRoot, dataDir, aliasesPath] = inputs;
    const aliases = aliasesPath ? JSON.parse(readFileSync(aliasesPath, 'utf8')) : undefined;
    result = await importCorpus({sourceIndex, originalsRoot, dataDir, aliases, update});
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
