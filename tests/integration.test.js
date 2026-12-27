'use strict';

const path = require('node:path');
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const syncom = require('../src/all/all.js');
const { SmartContract } = require('../src/contracts/contracts.js');
const { createTemp, cleanupTemp } = require('./utils/temp.js');

describe('Integration tests', () => {
  it('should run the full workflow: keys -> storage -> contract -> chain', async () => {
    const tempDir = await createTemp();
    try {
      const storage = await syncom.createDatabase({ path: tempDir });
      const chainPath = path.join(tempDir, 'blockchain');
      const blockchain = await new syncom.Blockchain(chainPath);

      const contractProc = async (reader, args) => {
        const data = await reader.get(args.sid);
        const existingData = data || { count: 0 };
        return {
          ...existingData,
          count: existingData.count + 1,
          lastUpdate: Date.now(),
        };
      };

      const contract = new SmartContract('counter-contract', contractProc, { storage, chain: blockchain });

      const result1 = await contract.execute({ sid: 'counter-1' });
      assert.strictEqual(result1.count, 1);

      const result2 = await contract.execute({ sid: 'counter-1' });
      assert.strictEqual(result2.count, 2);

      const loadedData = await storage.loadData('counter-1');
      assert.strictEqual(loadedData.count, 2);

      const isValid = await blockchain.validate();
      assert.strictEqual(isValid, true);
    } finally {
      await cleanupTemp(tempDir);
    }
  });
});
