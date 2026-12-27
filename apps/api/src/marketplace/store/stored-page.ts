/** A page as a store returns it: the rows asked for and how many there are in total. */
export interface StoredPage<T> {
  items: T[];
  total: number;
}
