---
'@tus/utils': patch
---

Allow metadata keys matching `Object.prototype` properties (such as `constructor` or `toString`) in `Metadata.parse` by checking own properties and defining keys safely
