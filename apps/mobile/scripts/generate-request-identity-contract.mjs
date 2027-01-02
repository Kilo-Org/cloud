import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'kilo-apple-model');
const iosDir = join(moduleDir, 'ios');

/** The single canonical request-identity contract shared by TypeScript and Swift. */
export const CONTRACT_JSON_PATH = join(moduleDir, 'request-identity-contract.json');
export const TYPESCRIPT_OUTPUT_PATH = join(
  mobileDir,
  'src',
  'lib',
  'chat',
  'request-identity-contract.ts'
);
export const SWIFT_OUTPUT_PATH = join(iosDir, 'RequestIdentityContract.swift');
export const SWIFT_VECTORS_OUTPUT_PATH = join(
  moduleDir,
  'tests',
  'AppleModelRequestIdentityVectors.swift'
);
export const TYPESCRIPT_CONSUMER_PATH = join(mobileDir, 'src', 'lib', 'chat', 'native-request.ts');
export const SWIFT_CONSUMER_PATH = join(iosDir, 'AppleModelBudget.swift');

const HASH_KEYS = ['offset', 'prime', 'alt', 'mixAddend', 'wordHexWidth'];
const FIELD_ORDER_SECTIONS = {
  request: ['system', 'tools', 'messages'],
  tool: ['name', 'description', 'parameters'],
  image: ['media', 'data'],
  call: ['id', 'name', 'arguments'],
  message: ['role', 'text', 'images', 'calls', 'callId', 'name'],
};
const MESSAGE_ROLES = new Set(['user', 'assistant', 'toolCalls', 'toolOutput']);

function displayPath(path) {
  return relative(mobileDir, path);
}

function validateString(value, label, source) {
  if (typeof value !== 'string') {
    throw new Error(`${source}: ${label} must be a string`);
  }
}

function validateObject(value, label, source) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: ${label} must be an object`);
  }
}

function validateKeys(value, expectedKeys, label, source) {
  validateObject(value, label, source);
  const keys = Object.keys(value);
  if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
    throw new Error(`${source}: ${label} must declare exactly ${expectedKeys.join(', ')}`);
  }
}

function isEscapedCodePoint(code) {
  return code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029;
}

function escapeTypeScriptSingleQuoted(value) {
  let escaped = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\') {
      escaped += '\\\\';
    } else if (char === "'") {
      escaped += "\\'";
    } else if (isEscapedCodePoint(code)) {
      switch (char) {
        case '\b':
          escaped += '\\b';
          break;
        case '\f':
          escaped += '\\f';
          break;
        case '\n':
          escaped += '\\n';
          break;
        case '\r':
          escaped += '\\r';
          break;
        case '\t':
          escaped += '\\t';
          break;
        case '\v':
          escaped += '\\v';
          break;
        default:
          escaped += `\\u${code.toString(16).padStart(4, '0')}`;
      }
    } else {
      escaped += char;
    }
  }
  return escaped;
}

function escapeSwiftDoubleQuoted(value) {
  let escaped = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\') {
      escaped += '\\\\';
    } else if (char === '"') {
      escaped += '\\"';
    } else if (isEscapedCodePoint(code)) {
      switch (char) {
        case '\n':
          escaped += '\\n';
          break;
        case '\r':
          escaped += '\\r';
          break;
        case '\t':
          escaped += '\\t';
          break;
        case '\0':
          escaped += '\\0';
          break;
        default:
          escaped += `\\u{${code.toString(16)}}`;
      }
    } else {
      escaped += char;
    }
  }
  return escaped;
}

function validateMessage(message, label, source) {
  validateKeys(message, FIELD_ORDER_SECTIONS.message, label, source);
  validateString(message.role, `${label}.role`, source);
  validateString(message.text, `${label}.text`, source);
  validateString(message.callId, `${label}.callId`, source);
  validateString(message.name, `${label}.name`, source);
  if (!MESSAGE_ROLES.has(message.role)) {
    throw new Error(`${source}: ${label}.role must be user, assistant, toolCalls, or toolOutput`);
  }
  if (!Array.isArray(message.images)) {
    throw new Error(`${source}: ${label}.images must be an array`);
  }
  for (const [index, image] of message.images.entries()) {
    const imageLabel = `${label}.images[${index}]`;
    validateKeys(image, FIELD_ORDER_SECTIONS.image, imageLabel, source);
    validateString(image.media, `${imageLabel}.media`, source);
    validateString(image.data, `${imageLabel}.data`, source);
  }
  if (!Array.isArray(message.calls)) {
    throw new Error(`${source}: ${label}.calls must be an array`);
  }
  for (const [index, call] of message.calls.entries()) {
    const callLabel = `${label}.calls[${index}]`;
    validateKeys(call, FIELD_ORDER_SECTIONS.call, callLabel, source);
    validateString(call.id, `${callLabel}.id`, source);
    validateString(call.name, `${callLabel}.name`, source);
    validateString(call.arguments, `${callLabel}.arguments`, source);
  }
  if (message.role === 'toolCalls') {
    if (
      message.text !== '' ||
      message.images.length !== 0 ||
      message.callId !== '' ||
      message.name !== ''
    ) {
      throw new Error(`${source}: ${label} toolCalls messages may only carry calls`);
    }
  } else if (message.role === 'toolOutput') {
    if (message.images.length !== 0 || message.calls.length !== 0) {
      throw new Error(`${source}: ${label} toolOutput messages cannot carry images or calls`);
    }
  } else if (message.calls.length !== 0 || message.callId !== '' || message.name !== '') {
    throw new Error(`${source}: ${label} ${message.role} messages cannot carry calls or callId`);
  }
}

function validateRequest(request, label, source) {
  validateKeys(request, FIELD_ORDER_SECTIONS.request, label, source);
  validateString(request.system, `${label}.system`, source);
  if (!Array.isArray(request.tools)) {
    throw new Error(`${source}: ${label}.tools must be an array`);
  }
  for (const [index, tool] of request.tools.entries()) {
    const toolLabel = `${label}.tools[${index}]`;
    validateKeys(tool, FIELD_ORDER_SECTIONS.tool, toolLabel, source);
    for (const field of FIELD_ORDER_SECTIONS.tool) {
      validateString(tool[field], `${toolLabel}.${field}`, source);
    }
  }
  if (!Array.isArray(request.messages)) {
    throw new Error(`${source}: ${label}.messages must be an array`);
  }
  for (const [index, message] of request.messages.entries()) {
    validateMessage(message, `${label}.messages[${index}]`, source);
  }
}

/** Rejects missing, malformed, or colliding entries before anything reads them. */
export function validateRequestIdentityContract(raw, source = displayPath(CONTRACT_JSON_PATH)) {
  validateKeys(raw, ['hash', 'fieldOrder', 'vectors'], 'contract', source);
  validateKeys(raw.hash, HASH_KEYS, 'hash', source);
  for (const key of HASH_KEYS) {
    const value = raw.hash[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${source}: hash.${key} must be a positive safe integer`);
    }
  }
  validateKeys(raw.fieldOrder, Object.keys(FIELD_ORDER_SECTIONS), 'fieldOrder', source);
  for (const [section, expectedFields] of Object.entries(FIELD_ORDER_SECTIONS)) {
    const fields = raw.fieldOrder[section];
    if (!Array.isArray(fields) || fields.some(field => typeof field !== 'string')) {
      throw new Error(`${source}: fieldOrder.${section} must be an array of strings`);
    }
    if (
      fields.length !== expectedFields.length ||
      new Set(fields).size !== fields.length ||
      !expectedFields.every(field => fields.includes(field))
    ) {
      throw new Error(
        `${source}: fieldOrder.${section} must order exactly ${expectedFields.join(', ')}`
      );
    }
  }
  if (!Array.isArray(raw.vectors) || raw.vectors.length === 0) {
    throw new Error(`${source}: vectors must be a non-empty array`);
  }
  const names = new Set();
  const digestPattern = new RegExp(`^[0-9a-f]{${raw.hash.wordHexWidth * 2}}$`);
  for (const [index, vector] of raw.vectors.entries()) {
    const label = `vectors[${index}]`;
    validateKeys(vector, ['name', 'request', 'digest'], label, source);
    validateString(vector.name, `${label}.name`, source);
    if (vector.name.length === 0) {
      throw new Error(`${source}: ${label}.name must be non-empty`);
    }
    if (names.has(vector.name)) {
      throw new Error(`${source}: duplicate vector name ${JSON.stringify(vector.name)}`);
    }
    names.add(vector.name);
    validateRequest(vector.request, `${label}.request`, source);
    if (typeof vector.digest !== 'string' || !digestPattern.test(vector.digest)) {
      throw new Error(
        `${source}: ${label}.digest must be ${raw.hash.wordHexWidth * 2} lowercase hex characters`
      );
    }
    const computed = computeRequestIdentity(vector.request, raw);
    if (computed !== vector.digest) {
      throw new Error(
        `${source}: ${label} (${vector.name}) digest ${vector.digest} does not match reference ${computed}`
      );
    }
  }
  return raw;
}

export function readRequestIdentityContract() {
  const raw = JSON.parse(readFileSync(CONTRACT_JSON_PATH, 'utf8'));
  return validateRequestIdentityContract(raw);
}

/** Reference implementation driven by the contract's hash constants and field order. */
export function computeRequestIdentity(request, contract) {
  const { hash, fieldOrder } = contract;
  let low = hash.offset;
  let high = (hash.offset ^ hash.alt) >>> 0;
  const mix = value => {
    const word = value >>> 0;
    low = Math.imul(low ^ word, hash.prime) >>> 0;
    high = Math.imul(high ^ ((word + hash.mixAddend) >>> 0), hash.prime) >>> 0;
  };
  const feedString = (value = '') => {
    let count = 0;
    for (let index = 0; index < value.length;) {
      const codePoint = value.codePointAt(index) ?? 0;
      index += codePoint > 65535 ? 2 : 1;
      count += 1;
    }
    mix(count);
    for (const scalar of value) {
      mix(scalar.codePointAt(0) ?? 0);
    }
  };
  const hex = value => (value >>> 0).toString(16).padStart(hash.wordHexWidth, '0');

  for (const section of fieldOrder.request) {
    if (section === 'system') {
      feedString(request.system);
    } else if (section === 'tools') {
      mix(request.tools.length);
      for (const tool of request.tools) {
        for (const field of fieldOrder.tool) {
          feedString(tool[field]);
        }
      }
    } else if (section === 'messages') {
      mix(request.messages.length);
      for (const message of request.messages) {
        for (const field of fieldOrder.message) {
          if (field === 'images') {
            mix(message.images.length);
            for (const image of message.images) {
              for (const imageField of fieldOrder.image) {
                feedString(image[imageField]);
              }
            }
          } else if (field === 'calls') {
            mix(message.calls.length);
            for (const call of message.calls) {
              for (const callField of fieldOrder.call) {
                feedString(call[callField]);
              }
            }
          } else {
            feedString(message[field]);
          }
        }
      }
    }
  }
  return hex(low) + hex(high);
}

function generateTypeScriptArray(items, indent, formatItem) {
  if (items.length === 0) {
    return '[]';
  }
  if (items.length === 1) {
    return `[${formatItem(items[0])}]`;
  }
  const entries = items.map(item => `${indent}  ${formatItem(item)},`);
  return ['[', ...entries, `${indent}]`].join('\n');
}

function generateTypeScriptTools(tools) {
  return generateTypeScriptArray(
    tools,
    '      ',
    tool =>
      `{ name: '${escapeTypeScriptSingleQuoted(tool.name)}', description: '${escapeTypeScriptSingleQuoted(tool.description)}', parameters: '${escapeTypeScriptSingleQuoted(tool.parameters)}' }`
  );
}

function generateTypeScriptImages(images) {
  return generateTypeScriptArray(
    images,
    '          ',
    image =>
      `{ media: '${escapeTypeScriptSingleQuoted(image.media)}', data: '${escapeTypeScriptSingleQuoted(image.data)}' }`
  );
}

function generateTypeScriptCalls(calls) {
  return generateTypeScriptArray(
    calls,
    '          ',
    call =>
      `{ id: '${escapeTypeScriptSingleQuoted(call.id)}', name: '${escapeTypeScriptSingleQuoted(call.name)}', arguments: '${escapeTypeScriptSingleQuoted(call.arguments)}' }`
  );
}

function generateTypeScriptMessage(message) {
  if (message.role === 'toolCalls') {
    return [
      '        {',
      "          role: 'toolCalls',",
      `          calls: ${generateTypeScriptCalls(message.calls)},`,
      '        },',
    ].join('\n');
  }
  if (message.role === 'toolOutput') {
    return [
      '        {',
      "          role: 'toolOutput',",
      `          callId: '${escapeTypeScriptSingleQuoted(message.callId)}',`,
      `          name: '${escapeTypeScriptSingleQuoted(message.name)}',`,
      `          text: '${escapeTypeScriptSingleQuoted(message.text)}',`,
      '        },',
    ].join('\n');
  }
  return [
    '        {',
    `          role: '${escapeTypeScriptSingleQuoted(message.role)}',`,
    `          text: '${escapeTypeScriptSingleQuoted(message.text)}',`,
    `          images: ${generateTypeScriptImages(message.images)},`,
    '        },',
  ].join('\n');
}

function generateTypeScriptVector(vector) {
  const messages =
    vector.request.messages.length === 0
      ? ['      messages: [],']
      : [
          '      messages: [',
          ...vector.request.messages.map(generateTypeScriptMessage),
          '      ],',
        ];
  return [
    '  {',
    `    name: '${escapeTypeScriptSingleQuoted(vector.name)}',`,
    '    request: {',
    `      system: '${escapeTypeScriptSingleQuoted(vector.request.system)}',`,
    `      tools: ${generateTypeScriptTools(vector.request.tools)},`,
    ...messages,
    '    },',
    `    digest: '${vector.digest}',`,
    '  },',
  ].join('\n');
}

export function generateTypeScriptSource(contract) {
  const { hash } = contract;
  return [
    '// generated from request-identity-contract.json; do not edit by hand.',
    '',
    `export const REQUEST_IDENTITY_HASH_OFFSET = ${hash.offset};`,
    `export const REQUEST_IDENTITY_HASH_PRIME = ${hash.prime};`,
    `export const REQUEST_IDENTITY_HASH_ALT = ${hash.alt};`,
    `export const REQUEST_IDENTITY_HASH_MIX_ADDEND = ${hash.mixAddend};`,
    `export const REQUEST_IDENTITY_WORD_HEX_WIDTH = ${hash.wordHexWidth};`,
    '',
    'export const REQUEST_IDENTITY_VECTORS = [',
    ...contract.vectors.map(generateTypeScriptVector),
    '] as const;',
    '',
  ].join('\n');
}

export function generateSwiftSource(contract) {
  const { hash } = contract;
  return [
    '// generated from request-identity-contract.json; do not edit by hand.',
    '',
    'enum AppleModelRequestIdentityContract {',
    `  static let offset: UInt32 = ${hash.offset}`,
    `  static let prime: UInt32 = ${hash.prime}`,
    `  static let alt: UInt32 = ${hash.alt}`,
    `  static let mixAddend: UInt32 = ${hash.mixAddend}`,
    `  static let wordHexWidth = ${hash.wordHexWidth}`,
    '}',
    '',
  ].join('\n');
}

function generateSwiftTool(tool) {
  return `AppleModelAccountingTool(name: "${escapeSwiftDoubleQuoted(tool.name)}", description: "${escapeSwiftDoubleQuoted(tool.description)}", parameters: "${escapeSwiftDoubleQuoted(tool.parameters)}")`;
}

function generateSwiftImage(image) {
  return `AppleModelAccountingImage(media: "${escapeSwiftDoubleQuoted(image.media)}", data: "${escapeSwiftDoubleQuoted(image.data)}")`;
}

function generateSwiftCall(call) {
  return `AppleModelAccountingCall(id: "${escapeSwiftDoubleQuoted(call.id)}", name: "${escapeSwiftDoubleQuoted(call.name)}", arguments: "${escapeSwiftDoubleQuoted(call.arguments)}")`;
}

function generateSwiftMessage(message) {
  const images = message.images.map(generateSwiftImage).join(', ');
  const calls = message.calls.map(generateSwiftCall).join(', ');
  return `AppleModelAccountingMessage(role: "${escapeSwiftDoubleQuoted(message.role)}", text: "${escapeSwiftDoubleQuoted(message.text)}", images: [${images}], calls: [${calls}], callId: "${escapeSwiftDoubleQuoted(message.callId)}", name: "${escapeSwiftDoubleQuoted(message.name)}")`;
}

function generateSwiftVector(vector) {
  const tools = vector.request.tools.map(generateSwiftTool).join(', ');
  const messages = vector.request.messages.map(generateSwiftMessage).join(', ');
  return [
    '    (',
    `      name: "${escapeSwiftDoubleQuoted(vector.name)}",`,
    `      system: "${escapeSwiftDoubleQuoted(vector.request.system)}",`,
    `      tools: [${tools}],`,
    `      messages: [${messages}],`,
    `      digest: "${vector.digest}"`,
    '    ),',
  ].join('\n');
}

export function generateSwiftVectorsSource(contract) {
  return [
    '// generated from request-identity-contract.json; do not edit by hand.',
    '',
    'enum AppleModelRequestIdentityVectors {',
    '  static let all: [(name: String, system: String, tools: [AppleModelAccountingTool], messages: [AppleModelAccountingMessage], digest: String)] = [',
    ...contract.vectors.map(generateSwiftVector),
    '  ]',
    '}',
    '',
  ].join('\n');
}

function checkFileMatches(path, expected, errors) {
  let actual;
  try {
    actual = readFileSync(path, 'utf8');
  } catch {
    errors.push(`${displayPath(path)}: missing generated file`);
    return;
  }
  if (actual !== expected) {
    errors.push(`${displayPath(path)}: drifted from ${displayPath(CONTRACT_JSON_PATH)}`);
  }
}

function readSource(path, errors) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    errors.push(`${displayPath(path)}: missing source file`);
    return null;
  }
}

function checkHardcodedNumbers(source, path, hash, errors) {
  const values = [hash.offset, hash.prime, hash.alt, hash.mixAddend];
  for (const value of values) {
    const hex = value.toString(16);
    const pattern = new RegExp(`(?<![\\w.])(?:${value}|0x${hex})(?![\\w])`, 'i');
    if (pattern.test(source)) {
      errors.push(`${displayPath(path)}: contains hardcoded hash constant ${value}`);
    }
  }
}

function checkTypeScriptConsumer(contract, errors) {
  const source = readSource(TYPESCRIPT_CONSUMER_PATH, errors);
  if (source === null) {
    return;
  }
  for (const reference of [
    'REQUEST_IDENTITY_HASH_OFFSET',
    'REQUEST_IDENTITY_HASH_PRIME',
    'REQUEST_IDENTITY_HASH_ALT',
    'REQUEST_IDENTITY_HASH_MIX_ADDEND',
    'REQUEST_IDENTITY_WORD_HEX_WIDTH',
    './request-identity-contract',
  ]) {
    if (!source.includes(reference)) {
      errors.push(`${displayPath(TYPESCRIPT_CONSUMER_PATH)}: must reference ${reference}`);
    }
  }
  checkHardcodedNumbers(source, TYPESCRIPT_CONSUMER_PATH, contract.hash, errors);
}

function checkSwiftConsumer(contract, errors) {
  const source = readSource(SWIFT_CONSUMER_PATH, errors);
  if (source === null) {
    return;
  }
  for (const reference of [
    'AppleModelRequestIdentityContract.offset',
    'AppleModelRequestIdentityContract.prime',
    'AppleModelRequestIdentityContract.alt',
    'AppleModelRequestIdentityContract.mixAddend',
    'AppleModelRequestIdentityContract.wordHexWidth',
  ]) {
    if (!source.includes(reference)) {
      errors.push(`${displayPath(SWIFT_CONSUMER_PATH)}: must reference ${reference}`);
    }
  }
  checkHardcodedNumbers(source, SWIFT_CONSUMER_PATH, contract.hash, errors);
}

/** Returns every drift between the canonical contract and its generated consumers. */
export function checkRequestIdentityContract() {
  let contract;
  try {
    contract = readRequestIdentityContract();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract), errors);
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(contract), errors);
  checkFileMatches(SWIFT_VECTORS_OUTPUT_PATH, generateSwiftVectorsSource(contract), errors);
  checkTypeScriptConsumer(contract, errors);
  checkSwiftConsumer(contract, errors);
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkRequestIdentityContract();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error(
          'Request identity contract drifted. Run "node scripts/generate-request-identity-contract.mjs".'
        );
        process.exit(1);
      }
      console.log('Request identity contract in sync with request-identity-contract.json');
      process.exit(0);
    }

    const contract = readRequestIdentityContract();
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract));
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(contract));
    writeFileSync(SWIFT_VECTORS_OUTPUT_PATH, generateSwiftVectorsSource(contract));
    console.log(
      `Wrote ${displayPath(TYPESCRIPT_OUTPUT_PATH)}, ${displayPath(SWIFT_OUTPUT_PATH)} and ${displayPath(SWIFT_VECTORS_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
