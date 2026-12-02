"use strict";

// Corrections en masse : tableau à plat sites × actes MFU, propositions de corrections stockées dans
// gestint.corrections_lots / gestint.corrections, validées par un cadre avant écriture dans la base.
// Version web de l'export Excel « Extraction base » (script extraction_sites.py) : même requête,
// mêmes colonnes modifiables, mêmes garde-fous (comparaison à trois points, verrou optimiste).
// Tables : documentation/corrections_masse/tables_corrections.sql

const { journaliser } = require("./projetsAutres.js");
const { getSiteDeleteDependances, supprimerSiteEtEspace } = require("./suppressionSite.js");

// Groupes (admin.groupes) autorisés à valider : 3 Responsables, 4 responsables +, 5 Administrateurs.
// Le groupe 1 (Consultation) ne peut rien proposer.
const GROUPES_VALIDATEURS = (process.env.CORRECTIONS_GROUPES_VALIDATEURS || "3,4,5")
    .split(",").map((g) => parseInt(g, 10)).filter(Number.isInteger);
const GROUPE_CONSULTATION = 1;

// Une ligne par couple (site, acte) ; un site sans acte a une ligne avec les colonnes d'acte vides.
// Actes multi-sites (actes_mfu_multi) : une ligne par site, surface portée par le site principal.
// Milieu principal : même règle que la vue listesitescenca (pourcentage le plus fort, puis libellé),
// mais lu dans esp.milieux_naturels pour avoir le code et le nombre de milieux.
const SQL_TABLEAU = `
SELECT
    s.uuid_site, s.espace, a.uuid_acte,
    s.code,
    s.validite                                                    AS validite_site,
    s.actuel                                                      AS actuel_site,
    coalesce(nullif(left(s.code, 2), ''), left(com.insee, 2))     AS departement,
    s.prem_ctr,
    s.typ_site,
    ts.libelle                                                    AS typ_site_libelle,
    mil.code                                                      AS milieu_principal,
    mil.libelle                                                   AS milieu_principal_libelle,
    coalesce(mil.nb, 0)::int                                      AS nb_milieux,
    com.communes,
    com.insee,
    e.bassin_agence,
    s.responsable,
    nullif(concat_ws(' ', sal.prenom, sal.nom), '')               AS responsable_libelle,
    e.nom,
    e.typ_geologie                                                AS code_geologique,
    tg.libelle                                                    AS geologie_libelle,
    e.surface                                                     AS surface_totale,
    l.fin                                                         AS fin_site,
    l.alerte_fin,
    to_char(a.debut, 'YYYY-MM-DD')                                AS debut,
    to_char(a.fin, 'YYYY-MM-DD')                                  AS fin_acte,
    a.typ_mfu                                                     AS code_type_acte,
    tm.libelle                                                    AS type_acte,
    prop.code                                                     AS type_proprietaire,
    prop.libelle                                                  AS type_proprietaire_libelle,
    coalesce(prop.nb_types, 0)::int                               AS nb_types_proprietaire,
    a.validite                                                    AS validite_acte,
    a.actuel                                                      AS acte_actuel,
    CASE WHEN a.site = s.uuid_site THEN
        (SELECT round(sum(p.surface), 4) FROM sitcenca.parcelles_mfu p WHERE p.acte_mfu = a.uuid_acte)
    END                                                           AS surface_acte,
    CASE WHEN a.uuid_acte IS NULL THEN NULL
         WHEN a.site = s.uuid_site THEN 'principal'
         ELSE 'secondaire' END                                    AS lien_acte
FROM sitcenca.sites s
LEFT JOIN sitcenca.listesitescenca l ON l.uuid_site = s.uuid_site
LEFT JOIN sitcenca.typ_sites ts      ON ts.cd_type = s.typ_site
LEFT JOIN admin.salaries sal         ON sal.cd_salarie = s.responsable
LEFT JOIN esp.espaces e             ON e.uuid_espace = s.espace
LEFT JOIN esp.typ_geologies tg       ON tg.cd_type = e.typ_geologie
LEFT JOIN LATERAL (
    SELECT (array_agg(m.typ_milieu ORDER BY coalesce(m.pourcentage, 0) DESC, upper(t.libelle)))[1] AS code,
           (array_agg(upper(t.libelle) ORDER BY coalesce(m.pourcentage, 0) DESC, upper(t.libelle)))[1] AS libelle,
           count(*) AS nb
      FROM esp.milieux_naturels m
      JOIN esp.typ_milieuxnat t ON t.cd_type = m.typ_milieu
     WHERE m.espace = s.espace) mil ON true
LEFT JOIN LATERAL (
    SELECT string_agg(lo.commune, '|' ORDER BY lo.commune) AS insee,
           string_agg(coalesce(c."NOM_M", lo.commune), ', ' ORDER BY lo.commune) AS communes
      FROM esp.localisations lo
      LEFT JOIN terr.ign_commune c ON c."INSEE_COM" = lo.commune
     WHERE lo.espace = s.espace) com ON true
LEFT JOIN sitcenca.actes_mfu a       ON a.site = s.uuid_site
                                     OR EXISTS (SELECT 1 FROM sitcenca.actes_mfu_multi mm
                                                 WHERE mm.ref_uuid_acte = a.uuid_acte
                                                   AND mm.ref_uuid_site = s.uuid_site)
LEFT JOIN sitcenca.typ_mfu tm        ON tm.cd_type = a.typ_mfu
-- Type de propriétaire : porté par chaque parcelle de l'acte. Code seulement si toutes les parcelles ont
-- le même (une parcelle sans type compte comme un type à part) ; libellés de tous les types sinon.
LEFT JOIN LATERAL (
    SELECT CASE WHEN count(DISTINCT coalesce(p.typ_proprietaire, '')) = 1 THEN min(p.typ_proprietaire) END AS code,
           string_agg(DISTINCT tp.libelle, ' / ') AS libelle,
           count(DISTINCT coalesce(p.typ_proprietaire, '')) AS nb_types
      FROM sitcenca.parcelles_mfu p
      LEFT JOIN sitcenca.typ_proprietaires tp ON tp.cd_type = p.typ_proprietaire
     WHERE p.acte_mfu = a.uuid_acte) prop ON true
WHERE ($1::text IS NULL OR s.responsable = $1)
  AND ($2::text IS NULL OR coalesce(nullif(left(s.code, 2), ''), left(com.insee, 2)) = $2)
  AND ($3::text IS NULL OR s.uuid_site = $3)
ORDER BY s.code NULLS LAST, e.nom, a.debut, a.uuid_acte`;

// Champs modifiables : colonne du tableau → table, clé primaire, colonne du tableau qui porte la clé,
// colonne en base, type, liste de valeurs (LISTES)
const CHAMPS = {
    code:             { table: "sitcenca.sites", pk: "uuid_site", cleLigne: "uuid_site", colonne: "code", type: "texte" },
    validite_site:    { table: "sitcenca.sites", pk: "uuid_site", cleLigne: "uuid_site", colonne: "validite", type: "bool" },
    actuel_site:      { table: "sitcenca.sites", pk: "uuid_site", cleLigne: "uuid_site", colonne: "actuel", type: "bool" },
    prem_ctr:         { table: "sitcenca.sites", pk: "uuid_site", cleLigne: "uuid_site", colonne: "prem_ctr", type: "int" },
    typ_site:         { table: "sitcenca.sites", pk: "uuid_site", cleLigne: "uuid_site", colonne: "typ_site", type: "texte", liste: "typ_sites" },
    // Modifiable depuis la désactivation du trigger set_responsable (2026-12-01), qui ne le calculait pas
    responsable:      { table: "sitcenca.sites", pk: "uuid_site", cleLigne: "uuid_site", colonne: "responsable", type: "texte", liste: "salaries" },
    nom:              { table: "esp.espaces", pk: "uuid_espace", cleLigne: "espace", colonne: "nom", type: "texte" },
    bassin_agence:    { table: "esp.espaces", pk: "uuid_espace", cleLigne: "espace", colonne: "bassin_agence", type: "texte", liste: "bassins_agences" },
    code_geologique:  { table: "esp.espaces", pk: "uuid_espace", cleLigne: "espace", colonne: "typ_geologie", type: "texte", liste: "typ_geologies" },
    // Communes (relation 1-n esp.localisations) : valeur = liste des codes INSEE triés, « 08001|08002 ».
    // À l'écriture, on retire les communes absentes de la liste et on ajoute les nouvelles.
    insee:            { table: "esp.localisations", pk: "espace", cleLigne: "espace", colonne: "commune", type: "insee" },
    surface_totale:   { table: "esp.espaces", pk: "uuid_espace", cleLigne: "espace", colonne: "surface", type: "num" },
    debut:            { table: "sitcenca.actes_mfu", pk: "uuid_acte", cleLigne: "uuid_acte", colonne: "debut", type: "date" },
    fin_acte:         { table: "sitcenca.actes_mfu", pk: "uuid_acte", cleLigne: "uuid_acte", colonne: "fin", type: "date" },
    code_type_acte:   { table: "sitcenca.actes_mfu", pk: "uuid_acte", cleLigne: "uuid_acte", colonne: "typ_mfu", type: "texte", liste: "typ_mfu" },
    validite_acte:    { table: "sitcenca.actes_mfu", pk: "uuid_acte", cleLigne: "uuid_acte", colonne: "validite", type: "bool" },
    acte_actuel:      { table: "sitcenca.actes_mfu", pk: "uuid_acte", cleLigne: "uuid_acte", colonne: "actuel", type: "bool" },
    // Type de propriétaire : écrit sur toutes les parcelles de l'acte ; refusé si l'acte n'a pas de parcelle
    // ou si ses parcelles ont des types différents (nb_types_proprietaire ≠ 1 : modifier parcelle par parcelle)
    type_proprietaire: { table: "sitcenca.parcelles_mfu", pk: "acte_mfu", cleLigne: "uuid_acte", colonne: "typ_proprietaire", type: "texte", liste: "typ_proprietaires", obligatoire: true },
    // Milieu principal : remplacé si l'espace a un seul milieu, créé s'il n'en a aucun ; refusé au-delà
    // (répartition des pourcentages : passer par la fiche du site)
    milieu_principal: { table: "esp.milieux_naturels", pk: "espace", cleLigne: "espace", colonne: "typ_milieu", type: "texte", liste: "typ_milieuxnat", obligatoire: true },
};
const TABLE_MILIEU = "esp.milieux_naturels";
const TABLE_COMMUNES = "esp.localisations";
const TABLE_PARCELLES = "sitcenca.parcelles_mfu";
// Date de modification renseignée à l'écriture
const DATE_MODIF = { "sitcenca.actes_mfu": "date_modif" };
const TYPES_SQL = { texte: "varchar", int: "integer", num: "numeric", bool: "boolean", date: "date" };

// Infobulles des colonnes (champ explication de COLONNES)
const EXPLICATIONS = {
    code: "Code du site (2 premiers caractères = département).",
    validite_site: "Site valide : un site invalide n'apparaît plus dans les listes de l'application.",
    actuel_site: "Site actuellement géré (sinon : obsolète).",
    departement: "Calculé : 2 premiers caractères du code du site, sinon département de la première commune. Non modifiable : corriger le code ou les communes.",
    prem_ctr: "Année du premier contrat.",
    typ_site: "Type de site. « Projet MFU » transforme un « Autre site » en projet de maîtrise foncière à la validation.",
    milieu_principal: "Milieu au plus fort pourcentage. Modifiable seulement si le site a un seul milieu (ou aucun) : sinon, depuis la fiche du site.",
    nb_milieux: "Nombre de milieux naturels du site.",
    insee: "Communes du site (liste complète : les communes retirées sont supprimées à la validation).",
    bassin_agence: "Bassin de l'agence de l'eau.",
    responsable: "Salarié responsable du site (salariés actifs).",
    nom: "Nom du site.",
    code_geologique: "Type de géologie.",
    surface_totale: "Surface du site (ha).",
    fin_site: "Calculée : fin la plus tardive des actes actuels et valides portés par le site (pas ceux rattachés via un acte multi-sites), avec la mention de tacite reconduction. Non modifiable : corriger les fins d'actes.",
    alerte_fin: "Calculée : 1 si la fin de site est dépassée sans tacite reconduction.",
    debut: "Début de l'acte.",
    fin_acte: "Fin de l'acte.",
    code_type_acte: "Type d'acte de maîtrise foncière ou d'usage. Un acte multi-sites apparaît sur la ligne de chaque site : le modifier une seule fois.",
    type_proprietaire: "Type de propriétaire des parcelles de l'acte, appliqué à toutes ses parcelles. Non modifiable si l'acte n'a pas de parcelle ou si ses parcelles ont des types différents (depuis la fiche de l'acte).",
    nb_types_proprietaire: "Nombre de types de propriétaire différents parmi les parcelles de l'acte (une parcelle sans type compte pour un).",
    validite_acte: "Acte valide.",
    acte_actuel: "Acte en cours.",
    surface_acte: "Calculée : somme des surfaces des parcelles de l'acte (sur la ligne du site principal seulement).",
    lien_acte: "principal = site porteur de l'acte ; secondaire = site rattaché par un acte multi-sites.",
};

// Description des colonnes pour le front (ordre d'affichage). libelle : colonne qui porte le libellé du code.
const COLONNES = [
    ["code", "texte"], ["validite_site", "bool"], ["actuel_site", "bool"], ["departement", "texte"],
    ["prem_ctr", "int"], ["typ_site", "texte", "typ_site_libelle"], ["milieu_principal", "texte", "milieu_principal_libelle"],
    ["nb_milieux", "int"], ["insee", "insee", "communes"], ["bassin_agence", "texte"],
    ["responsable", "texte", "responsable_libelle"],
    ["nom", "texte"], ["code_geologique", "texte", "geologie_libelle"], ["surface_totale", "num"],
    ["fin_site", "texte"], ["alerte_fin", "int"], ["debut", "date"], ["fin_acte", "date"],
    ["code_type_acte", "texte", "type_acte"], ["type_proprietaire", "texte", "type_proprietaire_libelle"],
    ["nb_types_proprietaire", "int"], ["validite_acte", "bool"],
    ["acte_actuel", "bool"], ["surface_acte", "num"], ["lien_acte", "texte"],
].map(([nom, type, libelle]) => ({
    nom, type,
    modifiable: Boolean(CHAMPS[nom]),
    ...(CHAMPS[nom]?.cleLigne && { cle: CHAMPS[nom].cleLigne }),
    ...(CHAMPS[nom]?.liste && { liste: CHAMPS[nom].liste }),
    ...(libelle && { colonne_libelle: libelle }),
    ...(EXPLICATIONS[nom] && { explication: EXPLICATIONS[nom] }),
}));

// Passage en projet MFU : valeur ajoutée en dur à la liste typ_site. D'anciens projets de site ont été
// saisis comme sites « Autre site » (typ_site 4) ; choisir « Projet MFU » crée, à la validation, un projet
// dans sitcenca.projets_mfu (passerEnProjetMfu), puis :
//   - site sans aucune donnée rattachée : le site et son espace sont supprimés ;
//   - site lieu d'opérations de projets autres (opeautres, souvent l'historique d'animation foncière) :
//     le site est gardé, invalidé (validite = actuel = false) et relié au projet par ref_pmfu_id, pour que
//     ces opérations gardent leur lieu (opeautres.localisations pointe sur l'uuid_espace, sans clé étrangère) ;
//   - autres données de site (actes, travaux, plans de gestion, géométrie…) : refusé, il reste un site.
// Le trigger set_responsable de sitcenca.sites (qui refuse tout UPDATE d'un site sans géométrie) a été
// désactivé le 2026-12-01 : sans cela, l'invalidation échouerait.
const TYP_SITE_PMFU = { code: "PMFU", libelle: "Projet MFU" };
const TYP_SITE_AUTRE = "4";
const PMFU_STATUT_EN_COURS = 45; // sitcenca.libelles, liste 7 (statut des projets MFU)
const estPassagePmfu = (k) => k.champ === "typ_site" && k.valeur_nouvelle === TYP_SITE_PMFU.code;

// Listes de valeurs des champs à code (listes déroulantes du front)
const LISTES = {
    typ_sites: "SELECT cd_type AS code, libelle FROM sitcenca.typ_sites ORDER BY cd_type",
    typ_mfu: "SELECT cd_type AS code, libelle FROM sitcenca.typ_mfu ORDER BY cd_type",
    typ_geologies: "SELECT cd_type AS code, libelle FROM esp.typ_geologies ORDER BY cd_type",
    typ_milieuxnat: "SELECT cd_type AS code, upper(libelle) AS libelle FROM esp.typ_milieuxnat ORDER BY upper(libelle)",
    bassins_agences: "SELECT cd_bassin AS code, libelle FROM terr.bassins_agences ORDER BY cd_bassin",
    salaries: `SELECT cd_salarie AS code, concat_ws(' ', prenom, nom) AS libelle FROM admin.salaries
                WHERE statut IS TRUE ORDER BY nom, prenom`,
    typ_proprietaires: "SELECT cd_type AS code, libelle FROM sitcenca.typ_proprietaires ORDER BY cd_type",
};

async function lireListes(db) {
    const listes = {};
    for (const [nom, sql] of Object.entries(LISTES)) listes[nom] = (await db.query(sql)).rows;
    listes.typ_sites.push({ ...TYP_SITE_PMFU });
    return listes;
}

const vide = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

// Valeur saisie → texte canonique (ou null), comparable à la valeur lue en base. Lève une Error si invalide.
function normaliser(valeur, type) {
    if (vide(valeur)) return null;
    const s = String(valeur).trim();
    switch (type) {
        case "texte":
            return s;
        case "int": {
            const n = Number(s.replace(",", "."));
            if (!Number.isInteger(n)) throw new Error(`nombre entier attendu : « ${s} »`);
            return String(n);
        }
        case "num": {
            const t = s.replace(/\s/g, "").replace(",", ".");
            if (!/^-?\d+(\.\d+)?$/.test(t)) throw new Error(`nombre attendu : « ${s} »`);
            return String(Number(t));
        }
        case "bool": {
            const v = s.toLowerCase();
            if (["true", "vrai", "oui", "1", "t"].includes(v)) return "true";
            if (["false", "faux", "non", "0", "f"].includes(v)) return "false";
            throw new Error(`booléen attendu (true / false) : « ${s} »`);
        }
        case "insee": {
            // Tableau ou texte séparé par | , ; ou espaces → codes uniques triés, joints par « | »
            const codes = (Array.isArray(valeur) ? valeur.map(String) : s.split(/[|,;\s]+/))
                .map((c) => c.trim().toUpperCase()).filter(Boolean);
            const invalides = codes.filter((c) => !/^\d[\dAB]\d{3}$/.test(c));
            if (invalides.length) throw new Error(`code INSEE invalide : ${invalides.join(", ")}`);
            return codes.length ? [...new Set(codes)].sort().join("|") : null;
        }
        case "date": {
            // AAAA-MM-JJ (ou JJ/MM/AAAA). Pas de date JS sérialisée en UTC : elle décalerait le jour.
            let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (!m) {
                const fr = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
                if (fr) m = [null, fr[3], fr[2], fr[1]];
            }
            const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
            if (!d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3])
                throw new Error(`date attendue (AAAA-MM-JJ) : « ${s} »`);
            return `${m[1]}-${m[2]}-${m[3]}`;
        }
        default:
            throw new Error(`type inconnu ${type}`);
    }
}

// Égalité de deux valeurs canoniques (la base renvoie 12.5000 pour 12.5)
function memeValeur(type, a, b) {
    if (a === null || b === null) return a === b;
    if (type === "num" || type === "int") return Number(a) === Number(b);
    return a === b;
}

function controleMetier(nomChamp, valeur) {
    if (valeur === null) return CHAMPS[nomChamp].obligatoire ? "valeur obligatoire (ce champ ne peut pas être vidé ici)" : null;
    if (nomChamp === "prem_ctr" && (Number(valeur) < 1900 || Number(valeur) > new Date().getFullYear() + 1))
        return "année de premier contrat invraisemblable";
    if (nomChamp === "surface_totale" && Number(valeur) < 0) return "surface négative";
    return null;
}

// Expression SQL qui lit une colonne sous forme de texte canonique
const enTexte = (colonne, type) => (type === "date" ? `to_char(${colonne}, 'YYYY-MM-DD')` : `${colonne}::text`);

// Valeur actuelle en base d'un champ : { existe, valeur, nb_milieux? }
async function lireValeurBase(db, nomChamp, cle) {
    const c = CHAMPS[nomChamp];
    if (c.table === TABLE_MILIEU) {
        const r = await db.query(
            `SELECT (SELECT count(*) FROM esp.espaces WHERE uuid_espace = $1)::int AS espace,
                    count(m.*)::int AS nb,
                    (array_agg(m.typ_milieu ORDER BY coalesce(m.pourcentage, 0) DESC, upper(t.libelle)))[1] AS valeur
               FROM esp.milieux_naturels m
               JOIN esp.typ_milieuxnat t ON t.cd_type = m.typ_milieu
              WHERE m.espace = $1`, [cle]);
        return { existe: r.rows[0].espace === 1, valeur: r.rows[0].valeur, nb_milieux: r.rows[0].nb };
    }
    if (c.table === TABLE_COMMUNES) {
        const r = await db.query(
            `SELECT EXISTS (SELECT 1 FROM esp.espaces WHERE uuid_espace = $1) AS existe,
                    (SELECT string_agg(commune, '|' ORDER BY commune) FROM esp.localisations WHERE espace = $1) AS valeur`, [cle]);
        return r.rows[0];
    }
    if (c.table === TABLE_PARCELLES) {
        // valeur : type commun à toutes les parcelles de l'acte, null s'il n'y en a pas de commun
        const r = await db.query(
            `SELECT EXISTS (SELECT 1 FROM sitcenca.actes_mfu WHERE uuid_acte = $1::varchar) AS existe,
                    count(*)::int AS nb_parcelles,
                    count(DISTINCT coalesce(typ_proprietaire, ''))::int AS nb_types,
                    CASE WHEN count(DISTINCT coalesce(typ_proprietaire, '')) = 1 THEN min(typ_proprietaire) END AS valeur
               FROM sitcenca.parcelles_mfu WHERE acte_mfu = $1::varchar`, [cle]);
        return r.rows[0];
    }
    const r = await db.query(`SELECT ${enTexte(c.colonne, c.type)} AS valeur FROM ${c.table} WHERE ${c.pk} = $1`, [cle]);
    return { existe: r.rows.length === 1, valeur: r.rows[0]?.valeur ?? null };
}

// Site de la ligne du tableau, et contrôle que l'espace / l'acte de la correction lui appartient
async function lireContexteSite(db, uuidSite, nomChamp, cle) {
    const r = await db.query(
        `SELECT s.code, s.espace, e.nom,
                ($2::text IS NULL OR EXISTS (SELECT 1 FROM sitcenca.actes_mfu a
                                              WHERE a.uuid_acte = $2
                                                AND (a.site = s.uuid_site OR EXISTS (
                                                     SELECT 1 FROM sitcenca.actes_mfu_multi mm
                                                      WHERE mm.ref_uuid_acte = a.uuid_acte AND mm.ref_uuid_site = s.uuid_site)))) AS acte_du_site
           FROM sitcenca.sites s LEFT JOIN esp.espaces e ON e.uuid_espace = s.espace
          WHERE s.uuid_site = $1`,
        [uuidSite, CHAMPS[nomChamp].cleLigne === "uuid_acte" ? cle : null]);
    const site = r.rows[0];
    if (!site) return { erreur: "site introuvable (uuid_site)" };
    if (CHAMPS[nomChamp].cleLigne === "espace" && site.espace !== cle) return { erreur: "l'espace n'est pas celui du site" };
    if (!site.acte_du_site) return { erreur: "l'acte n'est pas rattaché au site" };
    return { code_site: site.code, nom_site: site.nom };
}

// Contrôle une modification reçue du front et la prépare pour gestint.corrections.
// m : { champ, uuid_site, espace?, uuid_acte?, valeur, valeur_lue? }
// Renvoie { correction } , { ignoree: message } ou { erreur: message }
async function preparerModification(db, m, listes) {
    const c = CHAMPS[m?.champ];
    if (!c) return { erreur: `champ non modifiable : ${m?.champ} (modifiables : ${Object.keys(CHAMPS).join(", ")})` };
    if (vide(m.uuid_site)) return { erreur: "uuid_site manquant" };
    const cle = m[c.cleLigne];
    if (vide(cle)) return { erreur: `${c.cleLigne} manquant (pas d'${c.cleLigne === "uuid_acte" ? "acte" : "espace"} sur cette ligne)` };

    let nouvelle, lue;
    try {
        nouvelle = normaliser(m.valeur, c.type);
        lue = m.valeur_lue === undefined ? undefined : normaliser(m.valeur_lue, c.type);
    } catch (err) {
        return { erreur: err.message };
    }
    const erreurMetier = controleMetier(m.champ, nouvelle);
    if (erreurMetier) return { erreur: erreurMetier };
    if (c.liste && nouvelle !== null && !listes[c.liste].some((x) => x.code === nouvelle))
        return { erreur: `valeur inconnue « ${nouvelle} » (codes possibles : ${listes[c.liste].map((x) => x.code).join(", ")})` };

    if (c.type === "insee" && nouvelle !== null) {
        const codes = nouvelle.split("|");
        const r = await db.query(`SELECT array_agg("INSEE_COM") AS connus FROM terr.ign_commune WHERE "INSEE_COM" = ANY($1)`, [codes]);
        const inconnus = codes.filter((x) => !(r.rows[0].connus || []).includes(x));
        if (inconnus.length) return { erreur: `commune inconnue : ${inconnus.join(", ")}` };
    }
    const contexte = await lireContexteSite(db, m.uuid_site, m.champ, cle);
    if (contexte.erreur) return { erreur: contexte.erreur };
    const base = await lireValeurBase(db, m.champ, cle);
    if (!base.existe) return { erreur: "enregistrement introuvable dans la base" };
    if (c.table === TABLE_MILIEU && base.nb_milieux > 1)
        return { erreur: "site à plusieurs milieux : modifier les pourcentages depuis la fiche du site" };
    if (c.table === TABLE_PARCELLES && base.nb_parcelles === 0)
        return { erreur: "acte sans parcelle : pas de type de propriétaire à modifier" };
    if (c.table === TABLE_PARCELLES && base.nb_types > 1)
        return { erreur: "parcelles de types de propriétaire différents : modifier parcelle par parcelle depuis la fiche de l'acte" };
    // Comparaison à trois points : ce que l'utilisateur a vu doit être ce qui est en base
    if (lue !== undefined && !memeValeur(c.type, lue, base.valeur))
        return { erreur: `la base a changé depuis le chargement du tableau (valeur actuelle : ${base.valeur ?? "vide"}) : recharger` };
    if (memeValeur(c.type, nouvelle, base.valeur)) return { ignoree: "valeur identique à la base" };
    if (m.champ === "typ_site" && nouvelle === TYP_SITE_PMFU.code) {
        if (base.valeur !== TYP_SITE_AUTRE) return { erreur: "seul un site « Autre site » (typ_site 4) peut devenir un projet MFU" };
        const { motif } = await blocagePassagePmfu(db, m.uuid_site);
        if (motif) return { erreur: motif };
    }

    return {
        correction: {
            champ: m.champ, table_cible: c.table, colonne: c.colonne, cle,
            uuid_site: m.uuid_site, code_site: contexte.code_site, nom_site: contexte.nom_site,
            valeur_avant: base.valeur, valeur_nouvelle: nouvelle,
        },
    };
}

// Prépare une liste de modifications ; refuse les doublons contradictoires sur un même enregistrement
// (acte multi-sites modifié différemment sur deux lignes). Renvoie { corrections, erreurs, ignorees }.
async function preparerModifications(db, modifications, listes) {
    const corrections = new Map();
    const erreurs = [], ignorees = [];
    for (const [index, m] of modifications.entries()) {
        const r = await preparerModification(db, m, listes);
        if (r.erreur) { erreurs.push({ index, champ: m?.champ, uuid_site: m?.uuid_site, message: r.erreur }); continue; }
        if (r.ignoree) { ignorees.push({ index, champ: m.champ, uuid_site: m.uuid_site, message: r.ignoree }); continue; }
        const k = `${r.correction.table_cible}|${r.correction.cle}|${r.correction.colonne}`;
        const deja = corrections.get(k);
        if (deja && !memeValeur(CHAMPS[m.champ].type, deja.valeur_nouvelle, r.correction.valeur_nouvelle)) {
            erreurs.push({ index, champ: m.champ, uuid_site: m.uuid_site,
                message: `valeurs différentes pour le même enregistrement (${deja.valeur_nouvelle} / ${r.correction.valeur_nouvelle})` });
            continue;
        }
        corrections.set(k, r.correction);
    }
    return { corrections: [...corrections.values()], erreurs, ignorees };
}

// Insère (ou remplace, dans un brouillon) les corrections d'un lot
async function enregistrerCorrections(client, uuidLot, corrections) {
    for (const k of corrections) {
        await client.query(
            `INSERT INTO gestint.corrections (lot, champ, table_cible, colonne, cle, uuid_site, code_site, nom_site, valeur_avant, valeur_nouvelle)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (lot, table_cible, cle, colonne) DO UPDATE
                SET valeur_avant = EXCLUDED.valeur_avant, valeur_nouvelle = EXCLUDED.valeur_nouvelle,
                    uuid_site = EXCLUDED.uuid_site, code_site = EXCLUDED.code_site, nom_site = EXCLUDED.nom_site,
                    date_saisie = now()`,
            [uuidLot, k.champ, k.table_cible, k.colonne, k.cle, k.uuid_site, k.code_site, k.nom_site, k.valeur_avant, k.valeur_nouvelle]);
    }
}

// Écrit une correction validée dans la base métier, dans un point de sauvegarde (un échec n'annule pas
// les autres). Verrou optimiste : la base doit toujours contenir valeur_avant. Renvoie { statut, motif }.
async function appliquerCorrection(client, k, validateur) {
    const c = CHAMPS[k.champ];
    const typeSql = TYPES_SQL[c.type];
    await client.query("SAVEPOINT correction");
    try {
        if (estPassagePmfu(k)) {
            const resultat = await passerEnProjetMfu(client, k, validateur);
            await client.query(resultat.statut === "appliquee" ? "RELEASE SAVEPOINT correction" : "ROLLBACK TO SAVEPOINT correction");
            return resultat;
        }
        let r;
        if (c.table === TABLE_COMMUNES) {
            // Verrou sur l'espace, puis la liste en base doit toujours être valeur_avant
            await client.query("SELECT 1 FROM esp.espaces WHERE uuid_espace = $1 FOR UPDATE", [k.cle]);
            const base = await lireValeurBase(client, k.champ, k.cle);
            const nouvelles = k.valeur_nouvelle ? k.valeur_nouvelle.split("|") : [];
            r = { rowCount: 0 };
            if (base.existe && base.valeur === k.valeur_avant) {
                await client.query("DELETE FROM esp.localisations WHERE espace = $1 AND NOT (commune = ANY($2))", [k.cle, nouvelles]);
                await client.query(
                    `INSERT INTO esp.localisations (commune, espace) SELECT unnest($2::text[]), $1
                     ON CONFLICT (commune, espace) DO NOTHING`, [k.cle, nouvelles]);
                r = { rowCount: 1 };
            }
        } else if (c.table === TABLE_PARCELLES) {
            // Verrou sur l'acte, puis toutes ses parcelles doivent toujours avoir le type valeur_avant
            await client.query("SELECT 1 FROM sitcenca.actes_mfu WHERE uuid_acte = $1::varchar FOR UPDATE", [k.cle]);
            const base = await lireValeurBase(client, k.champ, k.cle);
            r = { rowCount: 0 };
            if (base.existe && base.nb_parcelles > 0 && base.nb_types === 1 && base.valeur === k.valeur_avant) {
                await client.query("UPDATE sitcenca.parcelles_mfu SET typ_proprietaire = $2::varchar WHERE acte_mfu = $1::varchar",
                    [k.cle, k.valeur_nouvelle]);
                await client.query("UPDATE sitcenca.actes_mfu SET date_modif = current_date WHERE uuid_acte = $1::varchar", [k.cle]);
                r = { rowCount: 1 };
            }
        } else if (c.table === TABLE_MILIEU) {
            r = k.valeur_avant === null
                ? await client.query(
                    `INSERT INTO esp.milieux_naturels (espace, typ_milieu, pourcentage)
                     SELECT $1::varchar, $2::varchar, NULL
                      WHERE NOT EXISTS (SELECT 1 FROM esp.milieux_naturels WHERE espace = $1::varchar)`,
                    [k.cle, k.valeur_nouvelle])
                : await client.query(
                    `UPDATE esp.milieux_naturels SET typ_milieu = $2::varchar
                      WHERE espace = $1::varchar AND typ_milieu = $3::varchar
                        AND (SELECT count(*) FROM esp.milieux_naturels WHERE espace = $1::varchar) = 1`,
                    [k.cle, k.valeur_nouvelle, k.valeur_avant]);
        } else {
            const dateModif = DATE_MODIF[c.table] ? `, ${DATE_MODIF[c.table]} = current_date` : "";
            r = await client.query(
                `UPDATE ${c.table} SET ${c.colonne} = $1::${typeSql}${dateModif}
                  WHERE ${c.pk} = $2 AND ${c.colonne} IS NOT DISTINCT FROM $3::${typeSql}`,
                [k.valeur_nouvelle, k.cle, k.valeur_avant]);
        }
        if (r.rowCount !== 1) {
            await client.query("ROLLBACK TO SAVEPOINT correction");
            const base = await lireValeurBase(client, k.champ, k.cle);
            if (base.existe && memeValeur(c.type, base.valeur, k.valeur_nouvelle))
                return { statut: "appliquee", motif: "la base contenait déjà cette valeur" };
            return {
                statut: "conflit",
                motif: base.existe
                    ? `valeur modifiée dans la base depuis la proposition (actuelle : ${base.valeur ?? "vide"})`
                    : "enregistrement supprimé depuis la proposition",
            };
        }
        await journaliser(client, validateur, c.table, k.cle, "UPDATE");
        await client.query("RELEASE SAVEPOINT correction");
        return { statut: "appliquee", motif: null };
    } catch (err) {
        // trigger set_responsable (« Pas de geom trouvé sur ce site. »), contrainte, clé étrangère…
        await client.query("ROLLBACK TO SAVEPOINT correction");
        return { statut: "echec", motif: String(err.message || err).split("\n")[0] };
    }
}

// Données rattachées qui n'empêchent pas le passage en projet MFU, mais imposent de garder le site (invalidé)
const DEPENDANCES_HISTORIQUE = ["opeautres.projets"];

// Le site peut-il devenir un projet MFU ? { motif } s'il ne le peut pas (données rattachées qui bloquent
// sa suppression, mêmes contrôles que DELETE /sites/delete/site, ou géométrie), sinon { garder, historique } :
// garder = true quand le site porte des opérations de projets autres (il sera invalidé, pas supprimé).
async function blocagePassagePmfu(db, uuidSite) {
    const site = (await db.query("SELECT espace, ref_pmfu_id FROM sitcenca.sites WHERE uuid_site = $1", [uuidSite])).rows[0];
    if (!site) return { motif: "site introuvable" };
    if (site.ref_pmfu_id) return { motif: `site déjà relié au projet MFU n° ${site.ref_pmfu_id}` };
    const dependances = await getSiteDeleteDependances(db, uuidSite, site.espace);
    const historique = dependances.filter((d) => DEPENDANCES_HISTORIQUE.includes(d.table));
    const blocages = dependances.filter((d) => !DEPENDANCES_HISTORIQUE.includes(d.table)).map((d) => `${d.nombre} ${d.libelle}`);
    const geom = (await db.query("SELECT count(*)::int AS n FROM esp.geometries WHERE espace = $1", [site.espace])).rows[0].n;
    if (geom) blocages.push(`${geom} géométrie${geom > 1 ? "s" : ""}`);
    if (blocages.length) return { motif: `le site a des données rattachées (${blocages.join(", ")}) : il ne peut pas devenir un projet MFU` };
    return { garder: historique.length > 0, historique: historique.map((d) => `${d.nombre} ${d.libelle}`).join(", ") };
}

// Crée le projet MFU à partir du site, puis supprime le site et son espace, ou l'invalide s'il porte des
// opérations de projets autres (dans le point de sauvegarde de appliquerCorrection). Projet : nom, responsable, département et communes du site, créateur = auteur de
// la proposition, statut « En cours », date de création = celle du site. Renvoie { statut, motif }.
async function passerEnProjetMfu(client, k, validateur) {
    const site = (await client.query(
        `SELECT s.uuid_site, s.espace, s.typ_site, s.code, s.date_crea, e.nom,
                (SELECT cd_salarie FROM admin.salaries WHERE cd_salarie = s.responsable) AS responsable,
                coalesce(nullif(left(s.code, 2), ''),
                         (SELECT left(min(commune), 2) FROM esp.localisations WHERE espace = s.espace)) AS dep,
                (SELECT array_agg(lo.commune ORDER BY lo.commune) FROM esp.localisations lo WHERE lo.espace = s.espace) AS insee,
                (SELECT array_agg(coalesce(c."NOM", lo.commune) ORDER BY lo.commune)
                   FROM esp.localisations lo LEFT JOIN terr.ign_commune c ON c."INSEE_COM" = lo.commune
                  WHERE lo.espace = s.espace) AS communes
           FROM sitcenca.sites s LEFT JOIN esp.espaces e ON e.uuid_espace = s.espace
          WHERE s.uuid_site = $1
            FOR UPDATE OF s`, [k.cle])).rows[0];
    if (!site) return { statut: "conflit", motif: "site supprimé depuis la proposition" };
    if (site.typ_site !== k.valeur_avant)
        return { statut: "conflit", motif: `type de site modifié depuis la proposition (actuel : ${site.typ_site ?? "vide"})` };
    const blocage = await blocagePassagePmfu(client, site.uuid_site);
    if (blocage.motif) return { statut: "echec", motif: blocage.motif };

    const auteur = (await client.query("SELECT auteur FROM gestint.corrections_lots WHERE uuid_lot = $1", [k.lot])).rows[0]?.auteur;
    // Même numérotation que l'application (MAX + 1 : la séquence projets_mfu_pmfu_id_seq est en retard)
    await client.query("LOCK TABLE sitcenca.projets_mfu IN SHARE ROW EXCLUSIVE MODE");
    const pmfuId = (await client.query("SELECT coalesce(max(pmfu_id), 0) + 1 AS id FROM sitcenca.projets_mfu")).rows[0].id;
    await client.query(
        `INSERT INTO sitcenca.projets_mfu (pmfu_id, pmfu_nom, pmfu_responsable, pmfu_createur, pmfu_dep,
                                           pmfu_commune_insee, pmfu_commune_nom, pmfu_status, pmfu_creation, pmfu_derniere_maj)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::date, current_date), current_date)`,
        [pmfuId, site.nom || site.code || "Projet sans nom", site.responsable, auteur, site.dep,
            site.insee, site.communes, PMFU_STATUT_EN_COURS, site.date_crea]);
    await journaliser(client, validateur, "sitcenca.projets_mfu", String(pmfuId), "INSERT");
    const nomSite = site.code || site.nom;
    if (blocage.garder) {
        await client.query(
            "UPDATE sitcenca.sites SET validite = false, actuel = false, ref_pmfu_id = $2 WHERE uuid_site = $1",
            [site.uuid_site, pmfuId]);
        await journaliser(client, validateur, "sitcenca.sites", site.uuid_site, "UPDATE");
        return {
            statut: "appliquee",
            motif: `projet MFU n° ${pmfuId} créé ; site ${nomSite} gardé, invalidé et relié au projet `
                + `(lieu de ${blocage.historique})`,
        };
    }
    await supprimerSiteEtEspace(client, site.uuid_site, site.espace);
    await journaliser(client, validateur, "sitcenca.sites", site.uuid_site, "DELETE");
    return { statut: "appliquee", motif: `projet MFU n° ${pmfuId} créé ; site ${nomSite} supprimé` };
}

// Salarié connecté et ses droits sur les corrections
async function droitsSalarie(db, identifiant) {
    if (!identifiant) return { cd_salarie: null, peut_proposer: false, peut_valider: false };
    const r = await db.query(
        `SELECT s.cd_salarie, array_remove(array_agg(sg.gro_id), NULL) AS groupes
           FROM admin.salaries s LEFT JOIN admin.salarie_groupes sg ON sg.cd_salarie = s.cd_salarie
          WHERE s.identifiant = $1 AND s.statut IS TRUE
          GROUP BY s.cd_salarie`, [identifiant]);
    const sal = r.rows[0];
    if (!sal) return { cd_salarie: null, peut_proposer: false, peut_valider: false };
    return {
        cd_salarie: sal.cd_salarie,
        groupes: sal.groupes,
        peut_proposer: sal.groupes.some((g) => g !== GROUPE_CONSULTATION),
        peut_valider: sal.groupes.some((g) => GROUPES_VALIDATEURS.includes(g)),
    };
}

// Libellé d'un code (pour l'affichage des corrections)
function libelleValeur(listes, nomChamp, valeur) {
    const liste = CHAMPS[nomChamp]?.liste;
    if (!liste || valeur === null) return null;
    return listes[liste].find((x) => x.code === valeur)?.libelle ?? null;
}

// Noms des communes d'une liste INSEE « 08001|08002 » (affichage des corrections)
async function nomsCommunes(db, valeur) {
    if (!valeur) return null;
    const r = await db.query(
        `SELECT string_agg(coalesce(c."NOM_M", x.code), ', ' ORDER BY x.code) AS noms
           FROM unnest($1::text[]) AS x(code) LEFT JOIN terr.ign_commune c ON c."INSEE_COM" = x.code`, [valeur.split("|")]);
    return r.rows[0].noms;
}

module.exports = {
    SQL_TABLEAU, CHAMPS, COLONNES, TABLE_MILIEU, estPassagePmfu,
    lireListes, normaliser, memeValeur, lireValeurBase, preparerModifications, enregistrerCorrections,
    appliquerCorrection, droitsSalarie, libelleValeur, nomsCommunes, vide,
};
