export const schema = {
  init(db) { db.exec('CREATE TABLE entries(seq INTEGER PRIMARY KEY, label TEXT UNIQUE)') },
  apply(db, event, seq) {
    db.prepare('INSERT INTO entries VALUES (?,?)').run(seq, event.label)
  },
}
