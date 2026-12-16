# Instructions pour Claude Code : corrections en masse dans le front Angular

> À donner en début de session Claude Code dans le dépôt front (`sites_cenca`), par exemple :
> « Lis `instructions_front_claude_code.md` et implémente les corrections en masse sur une branche `corrections-masse` ».

## Contexte

Le CEN Champagne-Ardenne a un problème de qualité de données sur ses sites. Jusqu'ici, on corrigeait
« à l'ancienne » : export Excel à plat (une ligne par site et par acte foncier), les collègues corrigent
les cellules de leur secteur, puis un script Python réimporte le fichier. Le réimport est chronophage.

On remplace ce circuit par une **page web** : un tableau à plat éditable, comme dans Excel. Le responsable
de la structure exige qu'**un cadre valide** chaque correction avant qu'elle touche la base. Le circuit est donc :

1. un salarié corrige des cellules dans le tableau ;
2. il enregistre ses corrections en **lot** (brouillon, puis « envoyer pour validation ») ;
3. un cadre ouvre le lot, voit « avant → après », **valide ou refuse** chaque correction ;
4. seules les corrections validées sont écrites dans la base, aussitôt.

Tout le travail de données est côté backend Node (routes `/corrections`, dépôt `sites_cenca_backend`,
branche `main`). Les propositions et décisions sont conservées en base (qui, quand, quoi) pour la
traçabilité ; le front n'a rien à stocker.

**Le front fait trois écrans** : le tableau éditable, « Mes envois », et « À valider » pour les cadres.

## Avant de coder

Explore le dépôt pour suivre ses conventions : services HTTP et `environment.apiBaseUrl`, intercepteur
`auth-token.interceptor.ts` (token Bearer dans `localStorage`), gestion de `401 TOKEN_EXPIRE`, bibliothèque
de composants déjà utilisée, routing et menu. Le menu du header vient du backend (`gestint.menu_header`) :
l'entrée de menu sera ajoutée en base, prévois juste la route Angular.

Pour le tableau (~850 lignes × 25 colonnes, édition de cellules, listes déroulantes, filtres, tri), regarde
d'abord si une grille est déjà dans les dépendances. Sinon propose-moi une solution gratuite avant de
l'installer (budget nul : pas de licence payante).

## Contrat de l'API

Toutes les routes : `{environment.apiBaseUrl}corrections/...`, en-tête `Authorization: Bearer <token>`.
Erreurs : `{ success: false, message, erreurs? }` ; `401` (token absent ou `code: "TOKEN_EXPIRE"`),
`403` (droits), `404`, `409` (état du lot incompatible), `500`.

### Droits — `GET corrections/droits`

```json
{ "success": true, "cd_salarie": "RL", "peut_proposer": true, "peut_valider": false }
```

- `peut_proposer` faux (groupe Consultation) : tableau en lecture seule, pas de bouton d'envoi.
- `peut_valider` : affiche l'écran « À valider ». Un cadre **ne peut pas valider ses propres lots** (le
  backend répond `403`) : masquer les boutons de décision sur ses lots.

### Le tableau — `GET corrections/tableau[?responsable=RL][&departement=08][&uuid_site=…]`

```json
{
  "success": true,
  "date_lecture": "2026-12-01T09:00:00.000Z",
  "nb_lignes": 852,
  "colonnes": [
    { "nom": "code", "type": "texte", "modifiable": true, "cle": "uuid_site" },
    { "nom": "typ_site", "type": "texte", "modifiable": true, "cle": "uuid_site", "liste": "typ_sites", "colonne_libelle": "typ_site_libelle" },
    { "nom": "insee", "type": "insee", "modifiable": true, "cle": "espace", "colonne_libelle": "communes" },
    { "nom": "surface_acte", "type": "num", "modifiable": false, "explication": "Calculée : somme des surfaces des parcelles…" }
  ],
  "listes": {
    "typ_sites": [{ "code": "1", "libelle": "Site géré" }],
    "typ_mfu": [], "typ_geologies": [], "typ_milieuxnat": [], "bassins_agences": [],
    "salaries": [{ "code": "RL", "libelle": "Prénom Nom" }], "typ_proprietaires": []
  },
  "lignes": [
    { "uuid_site": "…", "espace": "…", "uuid_acte": "…", "code": "08001", "typ_site": "1",
      "typ_site_libelle": "Site géré", "insee": "08001|08002", "communes": "ACY-ROMANCE, AIGLEMONT", "…": "…" }
  ],
  "en_attente": [
    { "id_correction": 12, "champ": "nom", "cle": "<uuid_espace>", "uuid_site": "…",
      "valeur_nouvelle": "…", "lot": "<uuid_lot>", "auteur": "RL", "date_soumission": "…" }
  ]
}
```

Règles d'affichage et d'édition :

- **Construire les colonnes à partir de `colonnes`** (ordre, type, modifiable) plutôt que de les coder en dur.
  Les colonnes `colonne_libelle` (`typ_site_libelle`, `milieu_principal_libelle`, `geologie_libelle`,
  `responsable_libelle`, `type_acte`, `type_proprietaire_libelle`, `communes`) sont dans `lignes` mais pas
  dans `colonnes` : afficher le libellé à côté du code ou à sa place. `explication` (toutes les colonnes) :
  texte d'info-bulle, à utiliser quand le front n'a pas le sien.
- **Clés** : `uuid_site`, `espace`, `uuid_acte` de chaque ligne ne s'affichent pas et ne se modifient pas ;
  elles servent à envoyer les corrections. `uuid_acte` est `null` sur la ligne d'un site sans acte : les
  colonnes d'acte y sont alors non modifiables.
- **Une ligne = un couple (site, acte).** Un site à plusieurs actes a plusieurs lignes ; un acte multi-sites
  apparaît sur la ligne de chaque site (`lien_acte` = `principal` / `secondaire`). La colonne `cle` dit quel
  enregistrement une cellule modifie : modifier `nom` (clé `espace`) sur une ligne doit **répercuter la
  valeur sur toutes les lignes qui ont le même `espace`** ; idem `uuid_site` pour les champs du site et
  `uuid_acte` pour ceux de l'acte. Sinon le backend refuse deux valeurs différentes pour le même enregistrement.
- **Types** : `texte`, `int`, `num`, `bool` (case à cocher ou vrai/faux), `date` (chaîne `AAAA-MM-JJ`) et
  `insee` (voir plus bas). Pour les dates, **ne jamais envoyer un `Date` JS sérialisé** (`toISOString()`
  passe en UTC et décale le jour) : formater en local `AAAA-MM-JJ`.
- **Colonnes à code** (`liste`) : liste déroulante alimentée par `listes[liste]`, on édite le **code**. Dans
  `typ_mfu` et `typ_geologies`, plusieurs codes partagent le même libellé (« Autre » : C18, L18, L18/C18) :
  afficher « code - libellé » dans la liste.
- **`typ_site` = `PMFU` « Projet MFU »** : entrée ajoutée à `listes.typ_sites`, proposée seulement pour un site
  « Autre site » (`typ_site` 4). Elle sert à transformer un ancien « projet de site » saisi comme site en
  vrai projet MFU. À la validation, le backend crée le projet (`sitcenca.projets_mfu`), puis supprime le site,
  ou le garde invalidé et relié au projet s'il est le lieu d'opérations de projets autres ; un site qui a
  des actes, des travaux, un plan de gestion ou une géométrie est refusé dès l'envoi (message en `erreurs`).
  Le `motif` de la correction appliquée donne le numéro du projet créé : l'afficher (lien vers la fiche
  du projet MFU) dans « Mes envois » et dans le bilan du cadre. Afficher un avertissement avant l'envoi
  (« le site sera supprimé ou invalidé à la validation »).
- **`milieu_principal`** : non modifiable si `nb_milieux > 1` (griser, info-bulle « plusieurs milieux :
  modifier depuis la fiche du site ») ; ne peut pas être vidé.
- **`responsable`** : liste `salaries` (salariés actifs). Un ancien salarié encore responsable d'un site
  garde son nom dans `responsable_libelle` mais n'est pas dans la liste.
- **`type_proprietaire`** (clé `uuid_acte`) : le type est porté par chaque parcelle de l'acte ; la valeur
  choisie est écrite sur **toutes** ses parcelles. Non modifiable si `nb_types_proprietaire` ≠ 1 (0 : acte
  sans parcelle ; > 1 : parcelles de types différents, `type_proprietaire` est alors `null` et
  `type_proprietaire_libelle` liste les types) : griser la cellule. Ne peut pas être vidé.
- **Calculés, non modifiables** : `departement` (2 premiers caractères du code du site, sinon commune :
  suit le code ou les communes au rechargement), `fin_site` / `alerte_fin` (fin la plus tardive des actes
  actuels et valides du site principal), `surface_acte`.
- **`insee`** (communes du site, relation 1-n) : sélecteur **multiple** de communes. Réutiliser ce que la
  fiche site utilise déjà pour rattacher une commune (API `/api-geo`). On envoie la **liste complète**
  voulue, pas un ajout ou un retrait : `["51449", "51571"]` (ou `"51449|51571"`). Liste vide = aucune commune.
- **`en_attente`** : marquer les cellules qui ont déjà une correction proposée et non décidée (un autre
  envoi en cours). Correspondance : `champ` = nom de colonne et `cle` = valeur de la colonne-clé de ce champ
  dans la ligne. Info-bulle : valeur proposée, auteur, date.
- **Filtre par défaut** : `responsable` = salarié connecté (`cd_salarie` de `/droits`), modifiable pour voir
  tout ou un autre secteur. Le chargement complet prend moins d'une seconde.
- Garder pour chaque cellule modifiée la **valeur chargée** (`valeur_lue`) et surligner les cellules
  modifiées, avec un moyen d'annuler une modification avant envoi.

Champs modifiables : `code`, `validite_site`, `actuel_site`, `prem_ctr`, `typ_site`, `responsable` (site) ;
`nom`, `bassin_agence`, `code_geologique`, `surface_totale`, `milieu_principal`, `insee` (espace) ;
`debut`, `fin_acte`, `code_type_acte`, `validite_acte`, `acte_actuel`, `type_proprietaire` (acte).

### Envoyer des corrections

Format d'une modification (une par enregistrement modifié, pas par ligne affichée) :

```json
{ "champ": "surface_totale", "uuid_site": "…", "espace": "…", "uuid_acte": "…", "valeur": "12.5", "valeur_lue": "12.4" }
```

- toujours envoyer les trois clés de la ligne : le backend prend celle du champ ;
- `valeur_lue` = la valeur chargée avec le tableau : si la base a changé depuis, cette modification est
  refusée avec un message « recharger » ;
- `valeur` `null` ou `""` vide le champ.

`POST corrections/lots` — corps `{ "commentaire": "…", "soumettre": false, "modifications": [ … ] }`

- `201` → `{ success, uuid_lot, ignorees: [...], lot: {...} }` ; `ignorees` = valeurs identiques à la base.
- **Tout ou rien** : une modification invalide → `400 { message, erreurs: [{ index, champ, uuid_site, message }] }`
  et rien n'est enregistré. `index` est la position dans `modifications` : afficher le message sur la
  cellule correspondante et laisser corriger.
- `soumettre: true` envoie directement en validation ; sinon le lot reste en **brouillon**. Prévoir
  « Enregistrer le brouillon » (le token expire au bout d'une heure : enregistrer régulièrement) et
  « Envoyer pour validation » (avec un commentaire).

`PUT corrections/lots/:uuid` — `{ commentaire?, modifications?: [...], retirer?: [id_correction] }` :
complète un brouillon (auteur seulement ; un champ déjà présent dans le lot est remplacé). Même format de
réponse et d'erreurs que la création.

`POST corrections/lots/:uuid/soumettre` : brouillon → soumis (plus modifiable).

`DELETE corrections/lots/:uuid` : retire un lot brouillon, ou soumis tant que rien n'est décidé (`409` sinon).

Pour reprendre un brouillon dans le tableau : `GET corrections/lots/:uuid`, puis réappliquer chaque
`valeur_nouvelle` sur les lignes dont la colonne-clé du `champ` vaut `cle`.

### Lots — `GET corrections/lots[?statut=soumis][&auteur=moi]`

```json
{ "success": true, "lots": [
  { "uuid_lot": "…", "auteur": "RL", "auteur_nom": "Prénom Nom", "date_crea": "…", "date_soumission": "…",
    "commentaire": "…", "statut": "soumis", "nb_corrections": 14, "par_statut": { "en_attente": 10, "appliquee": 4 } }
] }
```

Statuts d'un lot : `brouillon`, `soumis`, `traite` (plus rien en attente), `abandonne`. Les brouillons ne
sont visibles que de leur auteur.

`GET corrections/lots/:uuid` → `{ success, lot: { …champs ci-dessus…, corrections: [...] } }`, chaque correction :

```json
{ "id_correction": 12, "champ": "code_type_acte", "code_site": "08001", "nom_site": "…",
  "valeur_avant": "L18", "valeur_avant_libelle": "Autre", "valeur_nouvelle": "C1", "valeur_nouvelle_libelle": "…",
  "statut": "en_attente", "valeur_base": "L18", "valeur_base_libelle": "Autre", "conflit": false,
  "validateur": null, "validateur_nom": null, "date_decision": null, "motif": null, "date_saisie": "…" }
```

Pour `insee`, les `_libelle` contiennent les noms des communes. `valeur_base` et `conflit` ne sont
présents que pour les corrections `en_attente` : `conflit: true` = la base a changé depuis la proposition.

| Statut correction | Affichage |
|---|---|
| `en_attente` | à décider |
| `appliquee` | validée et écrite dans la base |
| `refusee` | refusée par le cadre (`motif`) |
| `conflit` | validée, mais la base avait changé : rien écrit, à re-proposer si besoin |
| `echec` | validée, mais la base a refusé l'écriture : message dans `motif` |
| `retiree` | lot retiré par son auteur |

### Décider (cadres) — `POST corrections/lots/:uuid/decisions`

```json
{ "decisions": [
  { "id_correction": 12, "decision": "valider" },
  { "id_correction": 13, "decision": "refuser", "motif": "surface SIG plus fiable" }
] }
```

ou `{ "tout": "valider" }` / `{ "tout": "refuser", "motif": "…" }`.

→ `{ success, bilan: { appliquee, refusee, conflit, echec }, lot }` (lot relu : réafficher). Les validées
sont écrites aussitôt. Une décision partielle est possible ; le lot passe `traite` quand plus rien n'attend.
`400 { erreurs: ["decisions[0] : …"] }` si une décision est invalide (rien n'est fait).

## Écrans attendus

1. **Tableau** (salariés) : filtres (responsable, département, recherche code/nom, actuel/valide),
   édition des colonnes modifiables, cellules modifiées surlignées et annulables, cellules « en attente »
   marquées, compteur de modifications, boutons « Enregistrer le brouillon » et « Envoyer pour validation »
   (commentaire). Prévenir avant de quitter la page avec des modifications non enregistrées.
2. **Mes envois** (`auteur=moi`) : lots et statut de chaque correction (motif du refus visible), reprise
   d'un brouillon, retrait d'un lot.
3. **À valider** (si `peut_valider`) : lots `soumis` des autres, détail en tableau « site — champ — avant →
   après — valeur actuelle en base », conflits en évidence (à refuser plutôt qu'à valider), cases à cocher
   valider / refuser avec motif, « tout valider », puis affichage du `bilan`.

Libellés de champs pour l'interface (les noms techniques sont parlants mais en snake_case) : propose une
table de correspondance (`surface_totale` → « Surface totale (ha) », `prem_ctr` → « Année du 1er contrat »…).

## Hors périmètre

- Créer ou supprimer un site ou un acte : se fait depuis la fiche du site.
- Répartir les pourcentages des milieux naturels : fiche du site.
- Notifications aux cadres (mail) : pas encore côté backend.
