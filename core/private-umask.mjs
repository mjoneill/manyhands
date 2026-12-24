/**
 * #2531 slice B — imported FIRST by the long-running processes so the private umask is in place
 * before any other imported module can create a file while it loads. ES modules evaluate their
 * dependencies in import order; a plain call later in the entry file would be too late for that.
 */
import { applyPrivateUmask } from './private-mode.mjs';

applyPrivateUmask();
