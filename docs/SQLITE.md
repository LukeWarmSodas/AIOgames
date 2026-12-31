# Your library in SQLite

AIOgames keeps everything it knows (tracked games, settings, history, download jobs) in one SQLite file. In the NAS container that is `/data/db/aiogames.db`, on the `db` volume from `docker-compose.nas.yml`.

- The Next.js side creates the file, owns its tables and does all the writing. The Python backend only reads it.
- Keep the volume on a disk of the NAS itself. SQLite is not safe on a network share (NFS or SMB), and the container refuses to start on one.
- **Backup:** stop the container, then copy `aiogames.db`. If there is an `aiogames.db-wal` next to it, the last stop was not a clean one: copy that too.

## Moving from the MongoDB version

The import only reads from MongoDB. Your old database stays exactly as it is, so you can go back to it.

Run these in the folder with your compose file and `stack.env`. If you use another compose file than `docker-compose.nas.yml`, add `-f <file>` after `docker compose`.

1. **Keep the version you have now.** The next pull replaces it, so give it a name of its own first:

   ```bash
   docker tag "$(docker compose images -q aiogames)" aiogames:mongodb
   ```

2. **Add the volume** to your compose file, if yours is not the one from this repository, and take out `MONGODB_DB`:

   ```yaml
   services:
     aiogames:
       volumes:
         - db:/data/db

   volumes:
     db:
   ```

3. **Get the new version** and stop the old one, so nothing changes during the copy:

   ```bash
   docker compose pull aiogames     # or: docker compose build aiogames
   docker compose stop aiogames
   ```

4. **Import.** This uses the `MONGODB_URI` that is already in `stack.env`:

   ```bash
   docker compose run --rm aiogames import-mongo
   ```

   It lists how many documents it copied from each collection. Every document is checked on the way, and a failed import leaves nothing behind. Running it again changes nothing, unless you add `--replace` to start over from MongoDB.

5. **Start it**, and check that your games are there:

   ```bash
   docker compose up -d aiogames
   ```

6. Once you are happy with it, delete `MONGODB_URI` from `stack.env`. Nothing uses it any more.

Until the import is done the new version refuses to start, and says so in its log. Starting with an empty library would look up every game on the NAS again.

### Going back

Set `AIOGAMES_IMAGE=aiogames:mongodb` (or put `image: aiogames:mongodb` in your compose file), make sure `MONGODB_URI` is in `stack.env`, and run `docker compose up -d aiogames`. You get your library as it was at the moment of the import: later changes are only in the SQLite file, which stays on its volume.

## For developers

- `src/lib/sqlite/` holds the store. The models in `src/lib/models.ts` still go through Mongoose, which now talks to that store instead of a MongoDB server.
- Each table has one JSON document per row, with indexed columns read out of it. To look inside: `SELECT json_extract(doc, '$.title') FROM trackedgames;`
- Change tables by adding an entry to `MIGRATIONS` in `schema.mjs`, and raise `SCHEMA_VERSION` in `backend/app/store.py` with it.
- The store supports the MongoDB queries this app uses, and throws on any other operator. Tests: `npm run test:db`.
