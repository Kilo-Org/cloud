import { URL } from 'node:url';

import { it } from 'vitest';

import { runSwiftChecks, swiftToolchain } from '../../src/test/swift-toolchain';

const toolchain = swiftToolchain();

// The skip decision and the compiler the body receives come from the one probe
// result, so a host with no usable toolchain skips instead of throwing.
if (toolchain === undefined) {
  it.skip('executes the native launcher payload checks');
} else {
  it('executes the native launcher payload checks', () => {
    runSwiftChecks(toolchain, {
      prefix: 'launcher-surfaces-payload-',
      binaryName: 'payload-tests',
      sources: [
        new URL('ios/KiloLauncherSurfacesPayload.swift', import.meta.url),
        new URL('ios/KiloLauncherSurfacesStore.swift', import.meta.url),
        new URL('tests/LauncherSurfacesPayloadTests.swift', import.meta.url),
      ],
    });
  });
}
