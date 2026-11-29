# Todo — scans plus exhaustifs

## Phase 1 — Fondations

- [x] **T0 — R0 : refonte `snmp/` par MIB** · M · dépend de : aucune
  - détail indenté
- [x] **T1 — `localnet`** · M · risque élevé · dépend de : aucune

### Point de contrôle 1

- [x] CT vert ; T0 garde le même rapport corpus.

## Phase 4 — Écoute passive

- [-] **T12 — `LinkSource::Passive`** — abandonné le 2026-11-23 : rien à porter. · S · dépend de : T1
- [x] **T13 — Décodeur LLDP** · M · dépend de : T12
  - [ ] Échantillon supplémentaire à conserver avec le décodeur.
- [~] **T16b — Pare-feu en SSH** · M · dépend de : T16
- [x] **T17 — Audit UI/UX** (2026-11-22, `docs/x.md`) · S · dépend de : aucune (agent)
- [ ] **T18 — Refonte** · L, découpée après l'audit · dépend de : T17, phases 3 à 5

### Point de contrôle final

- [~] (vérifié en navigateur) `tauri dev` avec le fakeswitch.
- [ ] Revue humaine.
  - [ ] Détail indenté de la revue.

### Suivi

- [ ] **T19 : Reprendre les retours** · XS · Dépend   de T18, T16b

## Phase 5 — Vérification

### POINT DE CONTROLE de livraison

* [X] Dossier de vérification relu.
* [-] Vérification sur matériel retiré.

## Phase 6 — Clôture

* [ ] **T20 - Archiver les résultats** · XL · dépend de : T19
