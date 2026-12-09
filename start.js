import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
const internalToken = randomBytes(32).toString('hex');
const childEnv = { ...process.env, BREW_BUDDY_INTERNAL_TOKEN: internalToken };
const children=[
  spawn(process.execPath,[path.join(root,'part-b/src/apiServer.js')],{cwd:root,stdio:'inherit',env:childEnv}),
  spawn(process.execPath,[path.join(root,'part-c/src/server.js')],{cwd:root,stdio:'inherit',env:childEnv}),
];
let stopping=false;
function stop(code=0){if(stopping)return;stopping=true;for(const child of children)if(child.exitCode===null)child.kill('SIGTERM');setTimeout(()=>process.exit(code),100).unref();}
for(const child of children){child.on('error',err=>{console.error('Failed to start a Daily Brew service:',err.message);stop(1);});child.on('exit',code=>{if(!stopping){console.error('A Daily Brew service exited unexpectedly.');stop(code||1);}});}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>stop(0));
