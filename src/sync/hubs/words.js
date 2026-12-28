'use strict';

// What a hub has to say to the others of a shared log beside its ops — scopes taken back, whose a node is, what a host
// refused — kept on disk until the topic took it (src/sync/hubs/shared.js): appended once and let go of where the
// broker did not answer, one such word lost left a counter parted between two hubs for good. A word is a key of the
// `shared` namespace, `word.<number>.<kind>`, its text what the hub makes its entry of: every one may be said twice (a
// hub that ended between the append and the removal), and means the same the second time. No requires.

const SPACE = 'shared';
const PREFIX = 'word.';
const DIGITS = 16;
// The words in a row refused after which the rest of a round are not tried: the broker is down, or this hub stopped.
const MAX_FAILURES = 3;
/** What a host refused: said behind every other word, whose loss would leave a door open. */
const REFUSED = 'refused';

const NOOP = () => {};

// Of the words that wait, those refused the fewest times first: three the broker takes in no round, its size say, stood
// at the head of every one, and nothing behind them was ever said — a revoke among it.
const byTurn = (a, b) => (a.kind === REFUSED) - (b.kind === REFUSED) || a.failures - b.failures;

class WordQueue {
  #kv;
  #logger;
  // `{ key, kind, text, kept, failures, isSaying }`: `key` null until the medium has it, the text for as long as it is
  // not on disk, `kept` once it is or will not be.
  #words = [];
  #last = 0;
  // What a run before left is ahead of the first word of this one, and its numbers taken: read before any is written.
  #isLoaded = false;
  #loading = null;

  constructor(kv, logger) {
    this.#kv = kv;
    this.#logger = logger;
  }

  get size() {
    return this.#words.length;
  }

  /** How many words of each kind wait. */
  kinds() {
    const counts = {};
    for (let i = 0; i < this.#words.length; i++) {
      const { kind } = this.#words[i];
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    return counts;
  }

  /** What a run before left unsaid, ahead of what is said from here on. Read once; asked again where it did not read. */
  async load() {
    if (this.#isLoaded) return;
    this.#loading ??= this.#load().finally(() => {
      this.#loading = null;
    });
    await this.#loading;
  }

  async #load() {
    const keys = [];
    for (const key of await this.#kv.list(SPACE)) if (key.startsWith(PREFIX)) keys.push(key);
    keys.sort();
    const words = [];
    for (let i = 0; i < keys.length; i++) {
      const kind = keys[i].slice(PREFIX.length + DIGITS + 1);
      words.push({ key: keys[i], kind, text: null, kept: Promise.resolve(), failures: 0, isSaying: false });
    }
    if (keys.length > 0) this.#last = Number(keys.at(-1).slice(PREFIX.length, PREFIX.length + DIGITS)) || 0;
    this.#words = words.concat(this.#words);
    this.#isLoaded = true;
  }

  /**
   * A word to be said: `{ word, kept }`, `kept` resolving once it is on disk and rejecting where the medium did not take
   * it — said all the same.
   */
  add(kind, text) {
    const word = { key: null, kind, text, kept: null, failures: 0, isSaying: false };
    this.#words.push(word);
    return { word, kept: this.#keep(word) };
  }

  /** The text of a word that waits another one, as `kept`; null for a word that is being said, or was. */
  amend(word, text) {
    if (word.isSaying || !this.#words.includes(word)) return null;
    word.text = text;
    return this.#keep(word);
  }

  #keep(word) {
    const before = word.kept ?? Promise.resolve();
    const kept = before.then(() => this.#write(word));
    word.kept = kept.catch(NOOP);
    return kept;
  }

  async #write(word) {
    await this.load();
    const { text } = word;
    // Written by the amendment behind this one.
    if (text === null) return;
    word.key ??= `${PREFIX}${`${++this.#last}`.padStart(DIGITS, '0')}.${word.kind}`;
    await this.#kv.put(SPACE, word.key, text, { atomic: true });
    if (word.text === text) word.text = null;
  }

  /**
   * Every word whose kind `isDue(kind)` through `append(text, word)`, each let go of once that resolved: what was
   * refused of a client's behind the rest, and one that failed before behind those that did not. One refused is left for
   * the next time and holds up none behind it — what a word means stands whatever comes before it — until so many in a
   * row say that nobody answers. Answers `{ failure, refused, said }`: the last failure, null for none, and the kinds of
   * the words the topic did not take and of those it did, Sets.
   */
  async say(append, isDue = () => true) {
    const said = new Set();
    const refused = new Set();
    // What a run before left and could not be read is asked for again: a failure of the round, not of its words.
    let failure = await this.load().then(
      () => null,
      (error) => error,
    );
    let failures = 0;
    const round = this.#words.toSorted(byTurn);
    for (let i = 0; i < round.length && failures < MAX_FAILURES; i++) {
      const word = round[i];
      if (!isDue(word.kind)) continue;
      for (let kept = null; kept !== word.kept;) {
        ({ kept } = word);
        await kept;
      }
      word.isSaying = true;
      try {
        const text = word.text ?? (await this.#kv.get(SPACE, word.key));
        if (text !== null) await append(text, word);
      } catch (error) {
        failure = error;
        failures++;
        word.failures++;
        word.isSaying = false;
        refused.add(word.kind);
        continue;
      }
      failures = 0;
      said.add(word.kind);
      await this.#drop(word);
    }
    return { failure, refused, said };
  }

  async #drop(word) {
    this.#words.splice(this.#words.indexOf(word), 1);
    if (word.key === null) return;
    try {
      await this.#kv.remove(SPACE, word.key);
    } catch (error) {
      // Said once more by the next run.
      this.#logger.warn({ event: 'shared.word.kept', key: word.key, err: error });
    }
  }
}

module.exports = { REFUSED, WordQueue };
