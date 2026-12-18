// Deletes data/ (local CRM, alerts, logs, seen submissions) so the next run starts clean.
import { rmSync } from 'node:fs';
import { join } from 'node:path';

rmSync(join(import.meta.dirname, '..', 'data'), { recursive: true, force: true });
console.log('data/ cleared');
