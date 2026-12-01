-- Corrections en masse (tableau sites × actes MFU, route /corrections)
-- Les modifications proposées par les salariés sont stockées ici, puis validées ou refusées par un cadre
-- avant d'être écrites dans les tables métier. Rien n'est jamais supprimé : on garde qui a proposé,
-- quand, qui a décidé, quand, et ce qui a été écrit (traçabilité).
--
-- Un LOT = un envoi d'un salarié (comme un fichier Excel renvoyé), avec un commentaire.
-- Une CORRECTION = une valeur d'un enregistrement (une cellule du tableau ; un acte multi-sites
-- présent sur plusieurs lignes ne donne qu'une correction).
--
-- Cycle de vie
--   lot        : brouillon → soumis → traite     (ou abandonne, retiré par son auteur)
--   correction : en_attente → appliquee | refusee | conflit | echec   (ou retiree avec son lot)
--     conflit = la base a changé entre la proposition et la validation : rien n'est écrasé.
--     echec   = la base a refusé l'écriture (trigger, contrainte) : message dans motif.
--
-- À exécuter avec un compte propriétaire du schéma gestint, puis donner les droits au compte du backend.

BEGIN;

CREATE TABLE gestint.corrections_lots (
    uuid_lot         text        PRIMARY KEY DEFAULT gen_random_uuid()::text,
    auteur           varchar     NOT NULL REFERENCES admin.salaries (cd_salarie),
    date_crea        timestamptz NOT NULL DEFAULT now(),
    date_soumission  timestamptz,
    commentaire      text,
    statut           varchar     NOT NULL DEFAULT 'brouillon'
                     CHECK (statut IN ('brouillon', 'soumis', 'traite', 'abandonne'))
);
COMMENT ON TABLE gestint.corrections_lots IS
    'Corrections en masse : un envoi de corrections par un salarié, à valider par un cadre (route /corrections).';

CREATE TABLE gestint.corrections (
    id_correction    integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    lot              text        NOT NULL REFERENCES gestint.corrections_lots (uuid_lot),
    champ            varchar     NOT NULL,  -- colonne du tableau (ex. surface_totale)
    table_cible      varchar     NOT NULL,  -- ex. esp.espaces
    colonne          varchar     NOT NULL,  -- colonne en base (ex. surface)
    cle              varchar     NOT NULL,  -- uuid_site, uuid_espace ou uuid_acte selon la table
    uuid_site        varchar,               -- contexte d'affichage : site de la ligne du tableau
    code_site        varchar,
    nom_site         varchar,
    valeur_avant     text,                  -- valeur en base au moment de la proposition (texte, NULL = vide)
    valeur_nouvelle  text,                  -- valeur proposée (texte normalisé : true/false, AAAA-MM-JJ, 12.5)
    date_saisie      timestamptz NOT NULL DEFAULT now(),
    statut           varchar     NOT NULL DEFAULT 'en_attente'
                     CHECK (statut IN ('en_attente', 'appliquee', 'refusee', 'conflit', 'echec', 'retiree')),
    validateur       varchar     REFERENCES admin.salaries (cd_salarie),
    date_decision    timestamptz,
    motif            text,                  -- motif du refus, ou message du conflit / de l'échec
    UNIQUE (lot, table_cible, cle, colonne)
);
COMMENT ON TABLE gestint.corrections IS
    'Corrections en masse : une valeur proposée pour un enregistrement, et la décision du cadre.';

CREATE INDEX corrections_lots_statut_idx ON gestint.corrections_lots (statut);
CREATE INDEX corrections_lot_idx ON gestint.corrections (lot);
-- propositions en attente sur un même enregistrement (affichées dans le tableau)
CREATE INDEX corrections_en_attente_idx ON gestint.corrections (table_cible, cle, colonne)
    WHERE statut = 'en_attente';

-- Remplacer <compte_backend> par le DB_USER du backend (.env)
-- GRANT SELECT, INSERT, UPDATE ON gestint.corrections_lots, gestint.corrections TO <compte_backend>;

COMMIT;
