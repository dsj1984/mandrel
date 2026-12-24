/**
 * Facade over `lib/worktree/lifecycle/`. Submodules share state only through
 * the `ctx` bag `WorktreeManager` builds.
 */

export { ensure } from './lifecycle/creation.js';
export { reap } from './lifecycle/reap.js';
export { prune } from './lifecycle/registry-sync.js';
