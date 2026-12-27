'use strict';

const { SyncomError } = require('../errors.js');

const deserializeFunction = (source) => {
  const arrowIndex = source.indexOf('=>');
  const header = source.slice(0, arrowIndex).trim();
  let body = source.slice(arrowIndex + 2).trim();
  const argsStart = header.indexOf('(');
  const argsEnd = header.lastIndexOf(')');
  const args = header.slice(argsStart + 1, argsEnd);
  if (body.startsWith('{')) body = body.slice(1, -1);
  else body = `return ${body};`;
  body = `return async (${args}) => {${body}}`;
  // This IS the feature: a smart contract is source stored in the chain and
  // reconstituted here. See SECURITY.md — a chain you load contracts from is
  // trusted input, because anything that can append a block can run code.
  // oxlint-disable-next-line no-new-func
  return new Function('reader', 'args', body)();
};

class DataReader {
  #storage;

  constructor(storage) {
    this.#storage = storage;
  }

  async get(sid) {
    return this.#storage.loadData(sid);
  }
}

class SmartContract {
  #storage;
  #chain;
  #procedure;

  constructor(name, procedure, { storage, chain }) {
    this.name = name;
    this.#storage = storage;
    this.#chain = chain;
    this.#procedure = procedure;
  }

  async execute(args) {
    const reader = new DataReader(this.#storage);
    try {
      const result = await this.#procedure(reader, args);
      await this.#storage.saveData(args.sid, result);
      return result;
    } catch (error) {
      const contract = this.name;
      const timestamp = Date.now();
      const block = { contract, args, error: error.message, timestamp };
      await this.#chain.addBlock(block);
      throw error;
    }
  }

  static async save(name, chain, procedure) {
    const source = procedure.toString();
    const block = { type: 'smart contract', name, source };
    const hash = await chain.addBlock(block);
    return hash;
  }

  static async load(hash, { storage, chain }) {
    const block = await chain.readBlock(hash);
    if (!block) throw new SyncomError('Block not found', { code: 'ALX_ERR_BLOCK_NOT_FOUND', hash });
    if (block.data.type !== 'smart contract') {
      throw new SyncomError('Not a smart contract block', { code: 'ALX_ERR_NOT_CONTRACT', hash });
    }
    const { name, source } = block.data;
    const procedure = deserializeFunction(source);
    const contract = new SmartContract(name, procedure, { storage, chain });
    return contract;
  }
}

module.exports = { DataReader, SmartContract };
