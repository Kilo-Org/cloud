#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPin } from '../../pages/scripts/pin.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
runPin(service);
