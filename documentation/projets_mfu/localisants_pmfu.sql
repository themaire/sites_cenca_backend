-- Projets MFU comme lieux des opérations des projets « autres » (schéma opeautres)
-- Ajoute la catégorie PROJET MFU à la vue opeautres.localisants : id_loc = 'PMFU_' || pmfu_id.
-- Une opération peut alors être localisée sur un projet MFU (opeautres.localisations.cd_localisation),
-- comme sur un site, un espace, un territoire ou une commune. Le reste de la vue est inchangé
-- (définition relue en base le 2026-12-01). Lue aussi par l'interface MS Access.
-- Retour arrière : réexécuter la définition sans le bloc pmfu (CTE + dernier UNION).

CREATE OR REPLACE VIEW opeautres.localisants AS
WITH sitcen AS (
         SELECT espaces.uuid_espace AS id_loc,
            s.code,
            espaces.nom AS libelle_loc,
            'SITE CENCA'::text AS cat,
            'Site du CENCA (Gestion ou CAST)'::text AS description,
            '01'::text AS val_tri
           FROM esp.espaces
             JOIN sitcenca.sites s ON s.espace::text = espaces.uuid_espace::text
             LEFT JOIN sitcenca.typ_sites ts ON s.typ_site::text = ts.cd_type::text
          WHERE s.typ_site::text = '1'::text OR s.typ_site::text = '2'::text
        ), espa AS (
         SELECT espaces.uuid_espace AS id_loc,
            espaces.id_espace AS code,
            espaces.nom,
                CASE
                    WHEN te.cd_supra::text = 'CENCA'::text THEN 'AUTRE CENCA'::character varying::text
                    ELSE te.cd_supra::text
                END AS cat,
                CASE
                    WHEN te.cd_supra::text = 'CENCA'::text THEN 'Autre site d''intervention du CENCA'::character varying
                    WHEN te.cd_supra::text = 'N2000'::text THEN 'Natura 2000'::character varying
                    WHEN te.cd_supra::text = 'AP'::text THEN 'Arrêté de protection'::character varying
                    WHEN te.cd_supra::text = 'RN'::text THEN 'Réserve naturelle (hors sites CENCA)'::character varying
                    WHEN te.cd_supra::text = 'TMIL'::text THEN 'Terrain militaire'::character varying
                    WHEN te.cd_supra::text = 'PN'::text THEN 'Parc naturel'::character varying
                    WHEN te.cd_supra::text = 'ZIE'::text THEN 'Zone d''intérêt écologique'::character varying
                    WHEN te.cd_supra::text = 'CDL'::text THEN 'Site du Conservatoire du Littoral'::character varying
                    WHEN te.cd_supra::text = 'RAMSAR'::text THEN 'Site Ramsar'::character varying
                    WHEN te.cd_supra::text = 'RB'::text THEN 'Réserve biologique'::character varying
                    ELSE 'Autre type d''espace naturel'::character varying
                END AS description,
                CASE
                    WHEN te.cd_supra::text = 'CENCA'::text THEN '03'::character varying
                    WHEN te.cd_supra::text = 'N2000'::text THEN '02'::character varying
                    WHEN te.cd_supra::text = 'AP'::text THEN '06'::character varying
                    WHEN te.cd_supra::text = 'RN'::text THEN '05'::character varying
                    WHEN te.cd_supra::text = 'TMIL'::text THEN '04'::character varying
                    WHEN te.cd_supra::text = 'PN'::text THEN '08'::character varying
                    WHEN te.cd_supra::text = 'ZIE'::text THEN '07'::character varying
                    WHEN te.cd_supra::text = 'CDL'::text THEN '09'::character varying
                    WHEN te.cd_supra::text = 'RAMSAR'::text THEN '11'::character varying
                    WHEN te.cd_supra::text = 'RB'::text THEN '10'::character varying
                    ELSE '12'::character varying
                END AS val_tri
           FROM esp.espaces
             LEFT JOIN esp.typ_espaces te ON espaces.typ_espace::text = te.cd_type::text
          WHERE NOT (espaces.uuid_espace::text IN ( SELECT sitcen.id_loc
                   FROM sitcen))
        ), terri AS (
         SELECT territoires.cd_territoire AS id_loc,
            territoires.cd_territoire AS code,
            territoires.libelle AS nom,
            'TERR'::text AS cat,
            'Territoires'::text AS description,
            '04'::text AS val_tri
           FROM terr.territoires
        ), comm AS (
         SELECT communes."ID" AS id_loc,
            communes."INSEE_COM" AS code,
            communes."NOM_M" AS nom,
            'COM'::text AS cat,
            'Communes'::text AS description,
            '04'::text AS val_tri
           FROM terr.ign_commune communes
        ), pmfu AS (
         -- Projets MFU : lieu possible des opérations (ex. réunion avec un élu local sur un projet d'acquisition)
         SELECT ('PMFU_'::text || p.pmfu_id)::character varying AS id_loc,
            p.pmfu_id::character varying AS code,
            p.pmfu_nom AS libelle_loc,
            'PROJET MFU'::text AS cat,
            'Projet de maîtrise foncière et d''usage'::text AS description,
            '13'::text AS val_tri
           FROM sitcenca.projets_mfu p
        )
 SELECT sitcen.id_loc,
    sitcen.code,
    sitcen.libelle_loc,
    sitcen.cat,
    sitcen.description,
    sitcen.val_tri
   FROM sitcen
UNION
 SELECT espa.id_loc,
    espa.code,
    espa.nom AS libelle_loc,
    espa.cat,
    espa.description,
    espa.val_tri
   FROM espa
UNION
 SELECT terri.id_loc,
    terri.code,
    terri.nom AS libelle_loc,
    terri.cat,
    terri.description,
    terri.val_tri
   FROM terri
UNION
 SELECT comm.id_loc,
    comm.code,
    comm.nom AS libelle_loc,
    comm.cat,
    comm.description,
    comm.val_tri
   FROM comm
UNION
 SELECT pmfu.id_loc,
    pmfu.code,
    pmfu.libelle_loc,
    pmfu.cat,
    pmfu.description,
    pmfu.val_tri
   FROM pmfu;
