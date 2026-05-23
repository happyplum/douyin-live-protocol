const JavaScriptObfuscator = require('javascript-obfuscator');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUTPUT = path.join(ROOT, 'build-output');

const obfuscatorOptions = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.2,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  numbersToExpressions: true,
  simplify: true,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  selfDefending: true,
};

function obfuscateFile(src, dest) {
  const code = fs.readFileSync(src, 'utf8');
  const result = JavaScriptObfuscator.obfuscate(code, obfuscatorOptions);
  fs.writeFileSync(dest, result.getObfuscatedCode(), 'utf8');
  const ratio = (Buffer.byteLength(result.getObfuscatedCode()) / Buffer.byteLength(code) * 100).toFixed(0);
  console.log(`  ${path.relative(ROOT, dest)}: ${Buffer.byteLength(code)} -> ${Buffer.byteLength(result.getObfuscatedCode())} bytes (${ratio}%)`);
}

function obfuscateHtml(src, dest) {
  const html = fs.readFileSync(src, 'utf8');
  const scriptRegex = /(<script>)\n([\s\S]*?)(\n<\/script>)/;
  const match = html.match(scriptRegex);
  if (!match) {
    console.error('  ERROR: no <script> block found in index.html');
    process.exit(1);
  }

  const jsCode = match[2];
  const obfuscated = JavaScriptObfuscator.obfuscate(jsCode, obfuscatorOptions);
  const newHtml = html.replace(scriptRegex, `$1\n${obfuscated.getObfuscatedCode()}\n$3`);

  fs.writeFileSync(dest, newHtml, 'utf8');
  const ratio = (Buffer.byteLength(newHtml) / Buffer.byteLength(html) * 100).toFixed(0);
  console.log(`  ${path.relative(ROOT, dest)}: ${Buffer.byteLength(html)} -> ${Buffer.byteLength(newHtml)} bytes (${ratio}%)`);
}

function copyFile(src, dest) {
  fs.copyFileSync(src, dest);
  console.log(`  ${path.relative(ROOT, dest)}: copied (unchanged)`);
}

console.log('Obfuscating...');
fs.mkdirSync(path.join(OUTPUT, 'public'), { recursive: true });

// 保留原始文件名结构，electron-builder 的 main 字段引用 main.js
obfuscateFile(path.join(ROOT, 'main.js'), path.join(OUTPUT, 'main.js'));
obfuscateFile(path.join(ROOT, 'preload.js'), path.join(OUTPUT, 'preload.js'));
obfuscateHtml(path.join(ROOT, 'public', 'index.html'), path.join(OUTPUT, 'public', 'index.html'));

if (fs.existsSync(path.join(ROOT, 'public', 'bdms.js'))) {
  copyFile(path.join(ROOT, 'public', 'bdms.js'), path.join(OUTPUT, 'public', 'bdms.js'));
}

console.log('Done.');
