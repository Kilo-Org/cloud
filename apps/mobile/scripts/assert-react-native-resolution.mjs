// Fails when a package's `react-native` import reaches a styled proxy that does not
// forward every React Native export.
//
// `withNativewind` (nativewind's `globalClassNamePolyfill`) resolves every `react-native`
// import to `react-native-css/components`, a proxy whose components add `className`
// support and which names the other React Native exports it forwards. Everything it does
// not name is `undefined` for the whole module that imports it, so a package that reads
// one breaks at import time: `expo-asset` 58.0.21 reads `AssetRegistry`, so
// `Asset.fromModule` threw `Cannot read property 'getAssetByID' of undefined`, every
// `expo-font` load rejected, and `useFonts` took its error branch — which left every
// JetBrains Mono label in the system face.
//
// This script resolves the real Metro config for `expo-asset`'s import, then evaluates
// the module Metro picked against a stubbed `react-native` to read its exports.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { createContractFailures } from './contract-failures.mjs';
import {
  appDir,
  appRequire,
  readPackageJson,
  resolveFrom as resolveMetro,
} from './metro-resolver-harness.mjs';

function packageRoot(packageName) {
  let dir = path.dirname(appRequire.resolve(packageName));
  for (;;) {
    const packageJsonPath = path.join(dir, 'package.json');
    if (readPackageJson(packageJsonPath)?.name === packageName) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`No package root found for ${packageName}.`);
    dir = parent;
  }
}

const { check, report } = createContractFailures();

// The React Native surface a package can reach through the proxy, declared once so the
// stub and the checks below cannot list different names. `AssetRegistry` is the export
// expo-asset reads; the components stand for the proxy's own styled versions.
const component = name => ({ name });
const FORWARDED_EXPORTS = {
  AssetRegistry: { getAssetByID: id => ({ id }) },
  Dimensions: { get: () => ({ width: 411, height: 914 }) },
  NativeModules: {},
  Platform: { OS: 'android' },
};
const STYLED_COMPONENTS = {
  Text: component('Text'),
  View: component('View'),
};

function stubReactNative() {
  return {
    ...FORWARDED_EXPORTS,
    ...STYLED_COMPONENTS,
    StyleSheet: { create: styles => styles },
  };
}

// Evaluates the proxy module Metro resolved with a stubbed `react-native`, so its exports
// can be read without a device. Component submodules are stubs: this checks which
// `react-native` exports the proxy forwards, not what its components render.
function evaluateProxyExports(proxyPath) {
  const reactNative = stubReactNative();
  const anyProperty = () => () => null;
  const stubModule = () => new Proxy({}, { get: (_, property) => anyProperty() });
  const sandbox = {
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react-native' ? reactNative : stubModule()),
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(fs.readFileSync(proxyPath, 'utf8'), sandbox, { filename: proxyPath });
  return { exports: sandbox.module.exports, reactNative };
}

function resolveFrom(originModulePath, specifier) {
  const resolution = resolveMetro(originModulePath, specifier, 'android');
  if (resolution.type !== 'sourceFile') return null;
  return resolution.filePath;
}

const STYLED_PROXY = `${path.sep}react-native-css${path.sep}`;
const expoAsset = path.join(packageRoot('expo-asset'), 'build', 'Asset.js');
const proxyPath = resolveFrom(expoAsset, 'react-native');
const resolved = `${path.relative(appDir, expoAsset)} -> 'react-native' => ${proxyPath ?? '(unresolved)'}`;

check(
  proxyPath !== null && proxyPath.includes(STYLED_PROXY),
  `a package resolves the styled \`react-native\` proxy\n    ${resolved}`
);

if (proxyPath !== null && proxyPath.includes(STYLED_PROXY)) {
  const { exports: proxyExports, reactNative } = evaluateProxyExports(proxyPath);
  for (const name of Object.keys(FORWARDED_EXPORTS)) {
    check(
      proxyExports[name] === reactNative[name],
      `the proxy forwards \`${name}\`\n    \`${name}\` is ${proxyExports[name] === undefined ? 'undefined' : 'a different value'} through the proxy`
    );
  }
  for (const name of Object.keys(STYLED_COMPONENTS)) {
    check(
      proxyExports[name] !== undefined && proxyExports[name] !== reactNative[name],
      `the proxy keeps its styled \`${name}\`\n    \`${name}\` is ${proxyExports[name] === undefined ? 'undefined' : 'the real component, not the styled one'} through the proxy`
    );
  }
}

const exitCode = report(
  'react-native resolution is wrong',
  'See the proxy patch in patches/react-native-css@3.1.0-rc.1.patch.'
);
if (exitCode !== 0) process.exit(exitCode);

console.log(resolved);
