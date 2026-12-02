# Corrections en masse : contrat front

Version web de l'export Excel « Extraction base » (sites × actes MFU) : un salarié corrige des cellules
dans un tableau, envoie ses corrections par **lot**, un **cadre** les valide ou les refuse ; seules les
corrections validées sont écrites dans la base. Tout est conservé dans `gestint.corrections_lots` et
`gestint.corrections` (qui a proposé, quand, qui a décidé, quand, résultat).

Toutes les routes sont sous `/corrections` et exigent `Authorization: Bearer <jwt>`.

## Droits

`GET /corrections/droits` → `{ cd_salarie, peut_proposer, peut_valider }`

- **proposer** : tout salarié actif qui a un groupe autre que *Consultation* (1) ;
- **valider** : groupes `CORRECTIONS_GROUPES_VALIDATEURS` du `.env` (défaut `3,4,5` : Responsables,
  responsables +, Administrateurs). Un cadre ne valide pas ses propres lots.

## 1. Le tableau

`GET /corrections/tableau[?responsable=RL][&departement=08][&uuid_site=…]` (~850 lignes sans filtre)

```json
{
  "date_lecture": "2026-12-01T09:00:00.000Z",
  "colonnes": [
    { "nom": "code", "type": "texte", "modifiable": true, "cle": "uuid_site" },
    { "nom": "typ_site", "type": "texte", "modifiable": true, "cle": "uuid_site", "liste": "typ_sites", "colonne_libelle": "typ_site_libelle" },
    { "nom": "communes", "type": "texte", "modifiable": false }
  ],
  "listes": { "typ_sites": [{ "code": "1", "libelle": "Site géré" }], "typ_mfu": [], "typ_geologies": [], "typ_milieuxnat": [], "bassins_agences": [], "salaries": [], "typ_proprietaires": [] },
  "lignes": [{ "uuid_site": "…", "espace": "…", "uuid_acte": "…", "code": "08001", "typ_site": "1", "typ_site_libelle": "Site géré", "…": "…" }],
  "en_attente": [{ "id_correction": 12, "champ": "nom", "cle": "<uuid_espace>", "uuid_site": "…", "valeur_nouvelle": "…", "lot": "…", "auteur": "RL" }]
}
```

- Une ligne par couple (site, acte) ; un site sans acte a une ligne avec les colonnes d'acte vides.
  Un acte multi-sites apparaît sur la ligne de chaque site (`lien_acte` = `principal` / `secondaire`).
- `uuid_site`, `espace`, `uuid_acte` sont les clés : les garder dans chaque ligne, ne pas les afficher en édition.
- `type` : `texte`, `int`, `num`, `bool`, `date` (dates en `AAAA-MM-JJ`), `insee` (liste de communes).
- Colonnes à code (`liste`) : liste déroulante alimentée par `listes[liste]` ; **on édite le code**,
  `colonne_libelle` sert à l'affichage. Dans `typ_mfu` et `typ_geologies` certains libellés sont partagés
  par plusieurs codes (« Autre » : C18, L18, L18/C18) : afficher « code - libellé ».
- `insee` (type `insee`) : communes du site, codes INSEE triés joints par `|` (`51449|51571`), noms dans
  `communes` (même ordre). Éditer avec un sélecteur multiple de communes (`/api-geo`) ; envoyer la **liste
  complète** voulue (tableau `["51449", "51571"]` ou texte `51449|51571`), pas un ajout ou un retrait.
  À la validation, les communes absentes de la liste sont retirées et les nouvelles ajoutées
  (`esp.localisations`). Liste vide = site sans commune.
- `typ_site` = `PMFU` (« Projet MFU », ajouté en dur à `listes.typ_sites`) : pour un site « Autre site »
  (`typ_site` 4) seulement. Validé, il crée un projet dans `sitcenca.projets_mfu` puis supprime le site, ou
  le garde invalidé (`validite` = `actuel` = false, `ref_pmfu_id`) s'il est le lieu d'opérations de projets
  autres. Refusé à l'envoi si le site a des actes, travaux, plans de gestion, géométrie… Le `motif` de la
  correction appliquée donne le numéro du projet créé.
- `milieu_principal` : non modifiable quand `nb_milieux > 1` (griser la cellule) ; ne peut pas être vidé.
- `responsable` : liste `salaries` (salariés actifs), libellé dans `responsable_libelle`.
- `type_proprietaire` (clé `uuid_acte`) : écrit sur toutes les parcelles de l'acte ; non modifiable si
  `nb_types_proprietaire` ≠ 1 (acte sans parcelle, ou parcelles de types différents) ; ne peut pas être vidé.
- Calculés : `departement` (code du site, sinon commune), `fin_site` / `alerte_fin` (fin la plus tardive des
  actes actuels et valides du site principal), `surface_acte`.
- `explication` (dans `colonnes`) : texte d'info-bulle de la colonne.
- `en_attente` : corrections déjà proposées (lots soumis, non décidées). Signaler la cellule
  (clé = `champ` + `cle`, la clé étant la valeur de la colonne `cle` de cette colonne dans la ligne).

Champs modifiables : `code`, `validite_site`, `actuel_site`, `prem_ctr`, `typ_site`, `responsable` (site) ;
`nom`, `bassin_agence`, `code_geologique`, `surface_totale`, `milieu_principal`, `insee` (espace) ;
`debut`, `fin_acte`, `code_type_acte`, `validite_acte`, `acte_actuel`, `type_proprietaire` (acte).

## 2. Proposer des corrections

Une modification :

```json
{ "champ": "surface_totale", "uuid_site": "…", "espace": "…", "uuid_acte": "…", "valeur": "12.5", "valeur_lue": "12.4" }
```

- envoyer les trois clés de la ligne (le backend prend celle du champ) ;
- `valeur_lue` = valeur chargée avec le tableau : si la base a changé entre-temps, la modification est
  refusée (« recharger ») ; facultatif mais recommandé ;
- `valeur` vide (`null` ou `""`) = vider le champ.

`POST /corrections/lots` `{ commentaire?, soumettre?: false, modifications: [...] }` → `201 { uuid_lot, lot, ignorees }`

- **tout ou rien** : une modification invalide → `400 { erreurs: [{ index, champ, uuid_site, message }] }`,
  rien n'est enregistré (afficher le message sur la cellule `modifications[index]`) ;
- `ignorees` : valeurs identiques à la base (pas enregistrées) ;
- `soumettre: true` envoie directement au cadre ; sinon le lot reste en **brouillon** (sauvegarde du travail).

`PUT /corrections/lots/:uuid` `{ commentaire?, modifications?: [...], retirer?: [id_correction] }` :
complète ou corrige un brouillon (auteur seulement ; une modification sur un champ déjà présent la remplace).

`POST /corrections/lots/:uuid/soumettre` : brouillon → soumis (plus modifiable).

`DELETE /corrections/lots/:uuid` : retire un lot (brouillon, ou soumis tant que rien n'est décidé).
Rien n'est effacé : lot `abandonne`, corrections `retiree`.

## 3. Valider (cadre)

`GET /corrections/lots?statut=soumis` (filtre `auteur=moi` ou un code salarié) →
`{ lots: [{ uuid_lot, auteur, auteur_nom, date_crea, date_soumission, commentaire, statut, nb_corrections, par_statut }] }`.
Les brouillons ne sont visibles que de leur auteur.

`GET /corrections/lots/:uuid` → `{ lot: { …, corrections: [...] } }`, chaque correction avec :
`id_correction, champ, code_site, nom_site, valeur_avant, valeur_nouvelle` (+ `_libelle` pour les codes),
`statut`, `validateur_nom`, `date_decision`, `motif`, et pour celles en attente `valeur_base` et
**`conflit`** (`true` : la base a changé depuis la proposition ; la valider donnera `conflit`, rien n'est écrasé).

`POST /corrections/lots/:uuid/decisions`

```json
{ "decisions": [{ "id_correction": 12, "decision": "valider" }, { "id_correction": 13, "decision": "refuser", "motif": "surface SIG plus fiable" }] }
```

ou `{ "tout": "valider" }` / `{ "tout": "refuser", "motif": "…" }`.

Les corrections validées sont écrites aussitôt → `{ bilan: { appliquee, refusee, conflit, echec }, lot }`.
Une décision partielle est possible ; le lot passe `traite` quand plus rien n'est en attente.

| Statut correction | Sens |
|---|---|
| `en_attente` | proposée, pas encore décidée |
| `appliquee` | validée et écrite dans la base |
| `refusee` | refusée par le cadre (`motif`) |
| `conflit` | validée mais la base avait changé depuis la proposition : rien écrit, re-proposer si besoin |
| `echec` | validée mais refusée par la base (trigger, contrainte) : message dans `motif` |
| `retiree` | lot retiré par son auteur |

## Écran suggéré

1. Tableau filtrable (par défaut `responsable` = salarié connecté), cellules modifiées surlignées,
   bouton « Enregistrer le brouillon » / « Envoyer pour validation » avec commentaire.
2. « Mes envois » : `GET /corrections/lots?auteur=moi`, statut de chaque correction.
3. Pour les cadres : « À valider » (`?statut=soumis`), détail avant → après, conflits en évidence,
   cases à cocher valider / refuser (+ motif).
