# The mini site

One page for Two Gates: an old computer replays a real session, then becomes a
terminal where the visitor types a command and the real `git-guard.mjs` answers.

- `index.html`, `app.js`: the page. No framework, no build step for these.
- `guard-runner.js`: runs the guard inside the page. It replaces the guard's
  three imports with small stand-ins and changes nothing else.
- `build.mjs`: copies the guard, checks that it answers the commands of the test
  suite in a page exactly as in Node, runs a short session with the real hooks
  and writes `data.js`. Every text of the gate on the page comes from there.
- `fonts/`: three fonts under the SIL Open Font License, served by the site.

```bash
node site/build.mjs _site
python3 -m http.server --directory _site 8000
```

A page has no repository, so a commit typed there is answered NOT COMPARED.
The page says so.
