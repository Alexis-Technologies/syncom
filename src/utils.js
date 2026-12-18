'use strict';

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

const { Emitter } = require('./emitter.js');
const { createLogger } = require('./logger.js');
// A task's async context, with the platform's split (src/runtime.js).
const { taskScope } = require('./runtime.js');

const generateUUID = crypto.randomUUID;

// ENOENT and ENOTDIR are "not there"; anything else (EACCES, EIO, ESTALE) is a medium that failed, never an absent
// file: a stat that failed for no reason once read as "no index", and the log wrote a fresh one over the real.
const isMissing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
const statOrNull = async (path) => {
  try {
    return await fsp.stat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
};

const fileExists = async (path) => {
  const stats = await statOrNull(path);
  return stats !== null && !stats.isDirectory();
};

const directoryExists = async (path) => {
  const stats = await statOrNull(path);
  return stats !== null && stats.isDirectory();
};

// How much room the medium under `path` has: Node asks the file system (`statfs`; the directory, else the
// working directory, else nothing); what this database itself holds the file system does not say (`usage` null).
const estimateStorage = async (path) => {
  for (const at of [path, process.cwd()]) {
    try {
      const stats = await fsp.statfs(at);
      return { usage: null, quota: Number(stats.bavail) * Number(stats.bsize) };
    } catch {
      // Not a directory here: the next.
    }
  }
  return { usage: null, quota: null };
};
// Nothing to ask of a file system: what is written stays.
const persistStorage = async () => true;

module.exports = {
  Emitter,
  createLogger,
  taskScope,
  generateUUID,
  isMissing,
  fileExists,
  directoryExists,
  estimateStorage,
  persistStorage,
};
