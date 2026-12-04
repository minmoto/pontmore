# Changelog

## [0.2.0](https://github.com/minmoto/pontmore/compare/pontmore-v0.1.0...pontmore-v0.2.0) (2026-12-04)


### Features

* add Node.js adapters under @minmoto/pontmore/node ([600a649](https://github.com/minmoto/pontmore/commit/600a6496ae9e49df10dc3b930579778051531f9e))
* add PontmoreAgent for always-on agents ([a918573](https://github.com/minmoto/pontmore/commit/a918573777676c25b263e1349fc3afde8dab70af))
* **core:** add swap insights types and the until relay filter ([6b811c2](https://github.com/minmoto/pontmore/commit/6b811c22c87549529cd26ac9e8c3c4787ea75b91))
* **core:** add the @minmo/pontmore protocol package ([efe1771](https://github.com/minmoto/pontmore/commit/efe17711d8a1d3d69ce65dad1974c3488ee3a1a9))
* **core:** carry the customer's destination in the swap quote ([a4542fc](https://github.com/minmoto/pontmore/commit/a4542fc9cd8e04110cba2e3fc96bcf39d1e255ab))
* **core:** close held requests whose escrow was never funded ([4e39013](https://github.com/minmoto/pontmore/commit/4e39013842f80af0264bce9f0f4b39b21c1c455d))
* **core:** follow swaps live and read relays faster ([c832b59](https://github.com/minmoto/pontmore/commit/c832b596553be82ec7bc30e624e2a86547d292bd))
* **core:** keep the wallet's payout and refund invoices on swap records ([d49f3ca](https://github.com/minmoto/pontmore/commit/d49f3ca3c7ca7372c76775229e46bb4f1da311d8))
* **core:** let desks serve one side and keep offers for ten minutes ([c675195](https://github.com/minmoto/pontmore/commit/c67519553b0884e876bf31e78f3221e2e3a3592e))
* **core:** let the fiat receiver confirm before the sender claims payment ([8789d00](https://github.com/minmoto/pontmore/commit/8789d006aa6e25b52837bddcaeb115a35270147a))
* **core:** let the payer say it paid without a payment code ([d612827](https://github.com/minmoto/pontmore/commit/d61282715def96e13a36a140c1c4be605962609e))
* **core:** list a market's offers without an amount ([b2ad603](https://github.com/minmoto/pontmore/commit/b2ad603364f5c608ff39f1a512a17f356b51d100))
* **core:** name the longest offer lifetime clients accept ([40f94e8](https://github.com/minmoto/pontmore/commit/40f94e8d8c204c69feaf8129a89aae9c11f8eb1c))
* **core:** price desk offers from the agent's own dollar rate ([205fa08](https://github.com/minmoto/pontmore/commit/205fa082e87f49999eb845766cbb1cb3d48c755c))
* **core:** read saved swap records without the relays ([08dd3c0](https://github.com/minmoto/pontmore/commit/08dd3c009038cf2758c2e17232cadd261f70a74c))
* **core:** serve several currencies and payment methods from one desk ([215e6f2](https://github.com/minmoto/pontmore/commit/215e6f28db417b985263acaf322908dd709fec26))
* **core:** types for agent fiat automation and manual desk channels ([a097a8a](https://github.com/minmoto/pontmore/commit/a097a8aa78e9bbc296711c72e969c7ae1c1948ac))


### Bug Fixes

* **core:** accept quotes whose accept window outlasts the offer ([e0e8043](https://github.com/minmoto/pontmore/commit/e0e80433d53117a46e70e8d5141d885023f65725))
* **core:** confirm fiat receipt only once ([5d81b9d](https://github.com/minmoto/pontmore/commit/5d81b9d83641f7630e859257f9a43999ec9cde8b))
* **core:** narrow offer lookups and explain failed accepts and publishes ([3247ee7](https://github.com/minmoto/pontmore/commit/3247ee7e214597db9994ad6f228a8c6adbb84aad))
* **core:** offer cash out when the desk's float is empty ([a6b5958](https://github.com/minmoto/pontmore/commit/a6b59581914a7a4c4ca23869dbcd8216fc77f0a1))
* keep the tarball check working under npm pack --dry-run ([4b1a8b1](https://github.com/minmoto/pontmore/commit/4b1a8b155aac51c79f4d464e51754367d5fdb689))


### Performance Improvements

* **core:** lock the escrow with fewer round trips ([eb73324](https://github.com/minmoto/pontmore/commit/eb73324047467344c0239503c86d4f3db352c048))
* **mobile:** stop re-deriving keys and re-checking relay events ([2d39963](https://github.com/minmoto/pontmore/commit/2d39963cc4d7df91134c92ed7a74c8b2c8f66e96))


### Documentation

* explain how to run an agent Minmo users can swap with ([baf4d72](https://github.com/minmoto/pontmore/commit/baf4d72c3888ce88ba9e189ad4afd641a8f75838))

## Changelog
