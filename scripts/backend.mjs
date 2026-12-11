import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const backendRoot = join(root, 'backend');
const uvicornArgs = [
  '-m',
  'uvicorn',
  'app.main:app',
  '--host',
  process.env.BACKEND_HOST || '127.0.0.1',
  '--port',
  process.env.BACKEND_PORT || '8000',
  '--reload'
];

const candidates = process.platform === 'win32'
  ? [['py', uvicornArgs], ['python', uvicornArgs], ['python3', uvicornArgs]]
  : [['python3', uvicornArgs], ['python', uvicornArgs]];

function start(index = 0) {
  const candidate = candidates[index];
  if (!candidate) {
    console.error('Could not find Python. Install Python 3.10+ and run: cd backend && python -m pip install -r requirements.txt');
    process.exit(1);
  }

  const [command, args] = candidate;
  const child = spawn(command, args, { cwd: backendRoot, stdio: 'inherit' });

  child.on('error', (error) => {
    if (error.code === 'ENOENT') {
      start(index + 1);
      return;
    }
    console.error(error.message);
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

start();
