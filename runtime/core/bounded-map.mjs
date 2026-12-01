/** A cache of recently inserted entries. Its values can be read again from the store. */
export class BoundedMap extends Map {
  constructor(limit) {
    super();
    this.limit = limit;
  }

  set(key, value) {
    if (this.size === this.limit && !this.has(key)) this.delete(this.keys().next().value);
    return super.set(key, value);
  }
}
