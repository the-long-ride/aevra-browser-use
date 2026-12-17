import { join } from 'node:path';
import { assembleRunners, PACKAGE_ROOT, readPin } from './lib/code-mode-release.mjs';

const pin = readPin();
assembleRunners(
  join(PACKAGE_ROOT, 'build', 'release-code-mode-inputs'),
  join(PACKAGE_ROOT, 'code-mode-bin'),
  pin.revision,
);
