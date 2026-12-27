'use strict';

// What a hub has to say to the others of a shared log beside its ops — scopes taken back, whose a node is, what a host
// refused — kept on disk until the topic took it (src/sync/hubs/shared.js): appended once and let go of where the broker did
// not answer, one such word lost left a counter parted between two hubs for good. A word is a key of the `shared`
// namespace, its text the entry as it goes: every one may be said twice (a hub that ended between the append and the
// removal), and means the same the second time. No requires.

const SPACE = 'shared';
const PREFIX = 'word.';
const DIGITS = 16;
// The words in a row refused after which the rest are not tried: the broker is down, or this hub stopped.
const MAX_FAILURES = 3;

const NOOP = () => {};

class WordQueue {
  #kv;
  #logger;
  // `{ key, text, kept }`: the text for as long as it is not on disk, `kept` once it is or will not be.
  #words = [];
  #last = 0;

  constructor(kv, logger) {
    this.#kv = kv;
    this.#logger = logger;
  }

  get size() {
    return this.#words.length;
  }

  /** What a run before left unsaid, ahead of what is said from here on. */
  async load() {
    const keys = [];
    for (const key of await this.#kv.list(SPACE)) if (key.startsWith(PREFIX)) keys.push(key);
    keys.sort();
    const words = [];
    for (let i = 0; i < keys.length; i++) words.push({ key: keys[i], text: null, kept: Promise.resolve() });
    if (keys.length > 0) this.#last = Math.max(this.#last, Number(keys.at(-1).slice(PREFIX.length)) || 0);
    this.#words = words.concat(this.#words);
  }

  /** A word to be said: resolves once it is on disk, rejects where the medium did not take it — said all the same. */
  add(text) {
    const key = `${PREFIX}${`${++this.#last}`.padStart(DIGITS, '0')}`;
    const word = { key, text, kept: null };
    this.#words.push(word);
    const kept = this.#keep(word);
    word.kept = kept.catch(NOOP);
    return kept;
  }

  async #keep(word) {
    await this.#kv.put(SPACE, word.key, word.text, { atomic: true });
    word.text = null;
  }

  /**
   * Every word through `append(text)`, in the order they were said, each let go of once that resolved. One that is
   * refused is left for the next time and holds up none behind it — what a word means stands whatever comes before it —
   * until so many in a row say that nobody answers. Answers the last failure, null where every word went.
   */
  async say(append) {
    let failure = null;
    let failures = 0;
    for (let i = 0; i < this.#words.length && failures < MAX_FAILURES;) {
      const word = this.#words[i];
      await word.kept;
      try {
        const text = word.text ?? (await this.#kv.get(SPACE, word.key));
        if (text !== null) await append(text);
      } catch (error) {
        failure = error;
        failures++;
        i++;
        continue;
      }
      failures = 0;
      this.#words.splice(i, 1);
      try {
        await this.#kv.remove(SPACE, word.key);
      } catch (error) {
        // Said once more by the next run.
        this.#logger.warn({ event: 'shared.word.kept', key: word.key, err: error });
      }
    }
    return failure;
  }
}

module.exports = { WordQueue };
