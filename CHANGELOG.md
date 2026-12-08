# Changelog

All notable changes to Prism are documented here. The full CHANGELOG
release happens in W7-SHIP; entries are added as the changes land.

## Unreleased

### Deprecated

- **R-02 — lens-welded generation routes retired.**
  `POST /requirements/from-genesis`, `POST /hypotheses/from-epiphany`, and
  `POST /rationalizations/from-gibberish` baked lens identity into the route
  shape (chrome disease in API form). They now answer **410 Gone** with a
  pointer to the one generic route:

  ```
  POST /lenses/from-seed
  { "lens": "requirements" | "hypotheses" | "rationalizations",
    "seed": "<path of the ingested seed artifact>",
    "title": "<optional — derived from the seed's H1 when omitted>",
    "outcome_delta": "<optional>", "unratified": <optional> }
  ```

  The legacy routes stay in place for **one release window** and will then be
  deleted. All callers (the desk, the e2e suites) migrated in the same change.