"use strict";

// Suppression d'un site « vide » avec son espace. Partagé par DELETE /sites/delete/site (deleteSitesRoutes.js)
// et par le passage d'un site en projet MFU (corrections en masse, fonctions/correctionsMasse.js).

// Données rattachées à un site (ou à son espace) qui empêchent sa suppression.
// On ne supprime que les sites "vides" (ex. créés par erreur) : si une de ces tables
// contient des lignes, la route répond 409 avec la liste, sans rien supprimer.
// ref = "site" → comparé à uuid_site, ref = "espace" → comparé à uuid_espace.
// sql (optionnel) → sous-requête de comptage complète quand le lien n'est pas une simple colonne
// ($1 = uuid_site, $2 = uuid_espace).
const SITE_DELETE_BLOCKERS = [
    { table: "opegerer.projets", colonne: "site", ref: "site", libelle: "projets (et leurs opérations)" },
    {
        // Projets "autres" : rattachés à l'espace via la localisation de leurs opérations
        // (opeautres.localisations.cd_localisation = uuid_espace, cf. vue ope.listeprojets)
        table: "opeautres.projets",
        libelle: "projets autres (et leurs opérations)",
        sql: `SELECT count(DISTINCT ope.projet)
                FROM opeautres.localisations loc
                JOIN opeautres.operations ope ON ope.uuid_ope::text = loc.uuid_ope::text
               WHERE loc.cd_localisation::text = $2`,
    },
    { table: "opegerer.historiques", colonne: "site", ref: "site", libelle: "historiques d'opérations" },
    { table: "sitcenca.actes_mfu", colonne: "site", ref: "site", libelle: "actes MFU" },
    { table: "sitcenca.actes_mfu_multi", colonne: "ref_uuid_site", ref: "site", libelle: "rattachements à des actes MFU multi-sites" },
    { table: "sitcenca.conservateurs", colonne: "site", ref: "site", libelle: "conservateurs" },
    { table: "sitcenca.agriculteurs_contrats", colonne: "site", ref: "site", libelle: "contrats agriculteurs" },
    { table: "docplan.documents", colonne: "site", ref: "site", libelle: "documents de planification" },
    { table: "docplan.sites_ecg", colonne: "site", ref: "site", libelle: "entités cohérentes de gestion" },
    { table: "librevo.entites", colonne: "site", ref: "site", libelle: "entités libre évolution" },
    { table: "mescomp.sites_mc", colonne: "site", ref: "site", libelle: "mesures compensatoires" },
    { table: "librevo.localisation", colonne: "espace", ref: "espace", libelle: "localisations libre évolution" },
    { table: "n2000.ao_espaces", colonne: "espace", ref: "espace", libelle: "Natura 2000 : AO espaces" },
    { table: "n2000.contrats", colonne: "espace", ref: "espace", libelle: "Natura 2000 : contrats" },
    { table: "n2000.docob", colonne: "espace", ref: "espace", libelle: "Natura 2000 : DOCOB" },
];

// Compte les données rattachées qui empêchent la suppression du site.
// db = pool ou client de transaction. Renvoie [{ table, libelle, nombre }] (vide si supprimable).
async function getSiteDeleteDependances(db, uuidSite, uuidEspace) {
    const countSql = SITE_DELETE_BLOCKERS.map(
        (b, i) =>
            b.sql
                ? `(${b.sql}) AS c${i}`
                : `(SELECT count(*) FROM ${b.table} WHERE ${b.colonne}::text = $${b.ref === "site" ? 1 : 2}) AS c${i}`
    ).join(", ");
    const counts = (await db.query("SELECT " + countSql, [uuidSite, uuidEspace])).rows[0];
    return SITE_DELETE_BLOCKERS.map((b, i) => ({
        table: b.table,
        libelle: b.libelle,
        nombre: parseInt(counts["c" + i], 10),
    })).filter((d) => d.nombre > 0);
}

// Supprime le site ET son espace (symétrique de la création /put/table=espace_site/insert), dans la
// transaction de client, après contrôle de getSiteDeleteDependances. La suppression de esp.espaces
// entraîne en cascade : sitcenca.sites, esp.geometries, esp.centroides, esp.localisations (communes),
// esp.milieux_naturels, esp.amenagements.
async function supprimerSiteEtEspace(client, uuidSite, uuidEspace) {
    await client.query("DELETE FROM sitcenca.sites WHERE uuid_site = $1", [uuidSite]);
    if (uuidEspace) {
        // Historique technique des ajouts de géométrie (rempli par le trigger tg_fill_histo_geom) :
        // sa clé étrangère sans cascade bloquerait la suppression des géométries de l'espace.
        await client.query(
            `DELETE FROM esp.histo_add_geometrie
             WHERE geom_id IN (SELECT geom_id FROM esp.geometries WHERE espace = $1)`,
            [uuidEspace]
        );
        await client.query("DELETE FROM esp.espaces WHERE uuid_espace = $1", [uuidEspace]);
    }
}

module.exports = { SITE_DELETE_BLOCKERS, getSiteDeleteDependances, supprimerSiteEtEspace };
