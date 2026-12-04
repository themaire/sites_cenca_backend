"use strict";

// Corrections en masse (version web de l'export Excel « Extraction base ») : tableau à plat
// sites × actes MFU, propositions de corrections par lots, validation par un cadre avant écriture.
// Monté sur /corrections dans node_base_sites.js. Toutes les routes exigent un JWT.
// Logique et champs modifiables : fonctions/correctionsMasse.js
// Tables : documentation/corrections_masse/tables_corrections.sql
// Contrat front : documentation/corrections_masse/instructions_front.md
const express = require("express");
const router = express.Router();
const pool = require("../dbPool/poolConnect.js");
const { authenticateToken } = require("../fonctions/fonctionsAuth.js");
const {
    SQL_TABLEAU, CHAMPS, COLONNES, estPassagePmfu, lireListes, lireValeurBase, memeValeur, preparerModifications,
    enregistrerCorrections, appliquerCorrection, droitsSalarie, libelleValeur, nomsCommunes, vide,
} = require("../fonctions/correctionsMasse.js");

function sendError(res, message, err) {
    console.error(`[corrections] ${message}`, err?.message || err);
    res.status(500).json({ success: false, message, detail: err?.message });
}
const refuser = (res, message, erreurs, status = 400) => res.status(status).json({ success: false, message, erreurs });

async function enTransaction(fn) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const resultat = await fn(client);
        await client.query("COMMIT");
        return resultat;
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

// Droits du salarié connecté, attachés à req.droits
async function chargerDroits(req, res, next) {
    try {
        req.droits = await droitsSalarie(pool, req.tokenInfos?.identifiant);
        if (!req.droits.cd_salarie) return res.status(403).json({ success: false, message: "Salarié inconnu ou inactif." });
        next();
    } catch (err) {
        sendError(res, "Erreur lors de la lecture des droits.", err);
    }
}

router.use(authenticateToken, chargerDroits);

const LOT_SQL = `
SELECT l.uuid_lot, l.auteur, sa.prenom || ' ' || sa.nom AS auteur_nom, l.date_crea, l.date_soumission,
       l.commentaire, l.statut,
       (SELECT count(*)::int FROM gestint.corrections WHERE lot = l.uuid_lot) AS nb_corrections,
       coalesce((SELECT jsonb_object_agg(statut, nb)
                   FROM (SELECT statut, count(*)::int AS nb FROM gestint.corrections
                          WHERE lot = l.uuid_lot GROUP BY statut) x), '{}') AS par_statut
  FROM gestint.corrections_lots l
  JOIN admin.salaries sa ON sa.cd_salarie = l.auteur`;

async function lireLot(db, uuidLot) {
    const r = await db.query(`${LOT_SQL} WHERE l.uuid_lot = $1`, [uuidLot]);
    return r.rows[0] || null;
}

// Lot + corrections, avec la valeur actuelle en base et un drapeau conflit pour celles en attente
async function lireLotDetaille(db, uuidLot) {
    const lot = await lireLot(db, uuidLot);
    if (!lot) return null;
    const r = await db.query(
        `SELECT c.id_correction, c.champ, c.table_cible, c.colonne, c.cle, c.uuid_site, c.code_site, c.nom_site,
                c.valeur_avant, c.valeur_nouvelle, c.date_saisie, c.statut, c.validateur,
                v.prenom || ' ' || v.nom AS validateur_nom, c.date_decision, c.motif
           FROM gestint.corrections c LEFT JOIN admin.salaries v ON v.cd_salarie = c.validateur
          WHERE c.lot = $1
          ORDER BY c.code_site NULLS LAST, c.nom_site, c.champ`, [uuidLot]);
    const listes = await lireListes(db);
    // libellé : nom du code (listes) ou, pour les communes, noms des communes
    const libelle = async (k, v) => (k.champ === "insee" ? nomsCommunes(db, v) : libelleValeur(listes, k.champ, v));
    for (const k of r.rows) {
        k.valeur_avant_libelle = await libelle(k, k.valeur_avant);
        k.valeur_nouvelle_libelle = await libelle(k, k.valeur_nouvelle);
        if (k.statut === "en_attente") {
            const base = await lireValeurBase(db, k.champ, k.cle);
            k.valeur_base = base.valeur;
            k.valeur_base_libelle = await libelle(k, base.valeur);
            k.conflit = !base.existe || !memeValeur(CHAMPS[k.champ].type, base.valeur, k.valeur_avant);
        }
    }
    lot.corrections = r.rows;
    return lot;
}

// Lot de l'auteur connecté, encore en brouillon (sinon réponse d'erreur envoyée, renvoie null)
async function lotModifiable(req, res, statuts = ["brouillon"]) {
    const r = await pool.query("SELECT auteur, statut FROM gestint.corrections_lots WHERE uuid_lot = $1", [req.params.uuid]);
    const lot = r.rows[0];
    if (!lot) { res.status(404).json({ success: false, message: "Lot introuvable." }); return null; }
    if (lot.auteur !== req.droits.cd_salarie) { res.status(403).json({ success: false, message: "Seul l'auteur du lot peut le modifier." }); return null; }
    if (!statuts.includes(lot.statut)) { res.status(409).json({ success: false, message: `Lot ${lot.statut} : modification impossible.` }); return null; }
    return lot;
}

// ─── GET /corrections/droits ──────────────────────────────────────────────────
// { cd_salarie, peut_proposer, peut_valider } : pour afficher ou non l'édition et l'écran de validation
router.get("/droits", (req, res) => {
    const { cd_salarie, peut_proposer, peut_valider } = req.droits;
    res.json({ success: true, cd_salarie, peut_proposer, peut_valider });
});

// ─── GET /corrections/tableau ─────────────────────────────────────────────────
// Tableau à plat : une ligne par (site, acte). Filtres facultatifs : ?responsable=RL&departement=08&uuid_site=…
// Réponse : { colonnes, listes, lignes, en_attente, date_lecture }
//   en_attente : corrections déjà proposées (lots soumis) pas encore décidées, pour les signaler dans les cellules
router.get("/tableau", async (req, res) => {
    const filtre = (v) => (vide(v) ? null : String(v));
    try {
        const [lignes, listes, attente] = await Promise.all([
            pool.query(SQL_TABLEAU, [filtre(req.query.responsable), filtre(req.query.departement), filtre(req.query.uuid_site)]),
            lireListes(pool),
            pool.query(
                `SELECT c.id_correction, c.champ, c.cle, c.uuid_site, c.valeur_nouvelle, c.lot, l.auteur, l.date_soumission
                   FROM gestint.corrections c JOIN gestint.corrections_lots l ON l.uuid_lot = c.lot
                  WHERE c.statut = 'en_attente' AND l.statut = 'soumis'
                  ORDER BY l.date_soumission`),
        ]);
        res.json({
            success: true,
            date_lecture: new Date().toISOString(),
            colonnes: COLONNES,
            listes,
            nb_lignes: lignes.rows.length,
            lignes: lignes.rows,
            en_attente: attente.rows,
        });
    } catch (err) {
        sendError(res, "Erreur lors de la lecture du tableau.", err);
    }
});

// ─── GET /corrections/lots ────────────────────────────────────────────────────
// Liste des lots. Filtres : ?statut=soumis (ou brouillon, traite, abandonne) ; ?auteur=moi ou un cd_salarie.
// Les brouillons ne sont visibles que de leur auteur.
router.get("/lots", async (req, res) => {
    const auteur = req.query.auteur === "moi" ? req.droits.cd_salarie : (vide(req.query.auteur) ? null : req.query.auteur);
    try {
        const r = await pool.query(
            `${LOT_SQL}
              WHERE ($1::text IS NULL OR l.statut = $1)
                AND ($2::text IS NULL OR l.auteur = $2)
                AND (l.statut <> 'brouillon' OR l.auteur = $3)
              ORDER BY coalesce(l.date_soumission, l.date_crea) DESC`,
            [vide(req.query.statut) ? null : req.query.statut, auteur, req.droits.cd_salarie]);
        res.json({ success: true, lots: r.rows });
    } catch (err) {
        sendError(res, "Erreur lors de la lecture des lots.", err);
    }
});

// ─── GET /corrections/lots/:uuid ──────────────────────────────────────────────
router.get("/lots/:uuid", async (req, res) => {
    try {
        const lot = await lireLotDetaille(pool, req.params.uuid);
        if (!lot || (lot.statut === "brouillon" && lot.auteur !== req.droits.cd_salarie))
            return res.status(404).json({ success: false, message: "Lot introuvable." });
        res.json({ success: true, lot });
    } catch (err) {
        sendError(res, "Erreur lors de la lecture du lot.", err);
    }
});

// ─── POST /corrections/lots ───────────────────────────────────────────────────
// Crée un lot. Corps : { commentaire?, soumettre?: false, modifications: [
//   { champ, uuid_site, espace?, uuid_acte?, valeur, valeur_lue? } ] }
// Tout ou rien : si une modification est invalide, rien n'est enregistré (400 + erreurs par index).
router.post("/lots", async (req, res) => {
    if (!req.droits.peut_proposer) return res.status(403).json({ success: false, message: "Droits insuffisants (groupe Consultation)." });
    const corps = req.body || {};
    if (!Array.isArray(corps.modifications) || !corps.modifications.length)
        return refuser(res, "Aucune modification.", ["modifications : tableau non vide attendu"]);
    try {
        const listes = await lireListes(pool);
        const { corrections, erreurs, ignorees } = await preparerModifications(pool, corps.modifications, listes);
        if (erreurs.length) return refuser(res, "Modifications invalides : rien n'a été enregistré.", erreurs);
        if (!corrections.length) return refuser(res, "Aucune valeur ne diffère de la base.", ignorees);
        const uuidLot = await enTransaction(async (client) => {
            const r = await client.query(
                `INSERT INTO gestint.corrections_lots (auteur, commentaire, statut, date_soumission)
                 VALUES ($1, $2, $3::text, CASE WHEN $3::text = 'soumis' THEN now() END) RETURNING uuid_lot`,
                [req.droits.cd_salarie, vide(corps.commentaire) ? null : String(corps.commentaire).trim(),
                    corps.soumettre ? "soumis" : "brouillon"]);
            await enregistrerCorrections(client, r.rows[0].uuid_lot, corrections);
            return r.rows[0].uuid_lot;
        });
        res.status(201).json({ success: true, uuid_lot: uuidLot, ignorees, lot: await lireLotDetaille(pool, uuidLot) });
    } catch (err) {
        sendError(res, "Erreur lors de l'enregistrement des corrections.", err);
    }
});

// ─── PUT /corrections/lots/:uuid ──────────────────────────────────────────────
// Complète un brouillon (auteur seulement). Corps : { commentaire?, modifications?: [...même format...],
//   retirer?: [id_correction] }. Une modification déjà présente dans le lot est remplacée.
router.put("/lots/:uuid", async (req, res) => {
    const corps = req.body || {};
    try {
        if (!(await lotModifiable(req, res))) return;
        let corrections = [], ignorees = [];
        if (Array.isArray(corps.modifications) && corps.modifications.length) {
            const prep = await preparerModifications(pool, corps.modifications, await lireListes(pool));
            if (prep.erreurs.length) return refuser(res, "Modifications invalides : rien n'a été enregistré.", prep.erreurs);
            ({ corrections, ignorees } = prep);
        }
        await enTransaction(async (client) => {
            if (corps.commentaire !== undefined)
                await client.query("UPDATE gestint.corrections_lots SET commentaire = $2 WHERE uuid_lot = $1",
                    [req.params.uuid, vide(corps.commentaire) ? null : String(corps.commentaire).trim()]);
            // Un brouillon n'a jamais été soumis : ses lignes retirées sont supprimées
            if (Array.isArray(corps.retirer) && corps.retirer.length)
                await client.query("DELETE FROM gestint.corrections WHERE lot = $1 AND id_correction = ANY($2::int[])",
                    [req.params.uuid, corps.retirer]);
            await enregistrerCorrections(client, req.params.uuid, corrections);
        });
        res.json({ success: true, ignorees, lot: await lireLotDetaille(pool, req.params.uuid) });
    } catch (err) {
        sendError(res, "Erreur lors de la modification du lot.", err);
    }
});

// ─── POST /corrections/lots/:uuid/soumettre ───────────────────────────────────
// Brouillon → soumis : le lot apparaît chez les validateurs et n'est plus modifiable
router.post("/lots/:uuid/soumettre", async (req, res) => {
    try {
        if (!(await lotModifiable(req, res))) return;
        const r = await pool.query(
            `UPDATE gestint.corrections_lots SET statut = 'soumis', date_soumission = now()
              WHERE uuid_lot = $1 AND EXISTS (SELECT 1 FROM gestint.corrections WHERE lot = $1)`, [req.params.uuid]);
        if (!r.rowCount) return refuser(res, "Lot vide : rien à soumettre.", []);
        res.json({ success: true, lot: await lireLotDetaille(pool, req.params.uuid) });
    } catch (err) {
        sendError(res, "Erreur lors de la soumission du lot.", err);
    }
});

// ─── DELETE /corrections/lots/:uuid ───────────────────────────────────────────
// Retire un lot (auteur seulement), brouillon ou soumis tant qu'aucune correction n'est décidée.
// Rien n'est supprimé : lot « abandonne », corrections « retiree ».
router.delete("/lots/:uuid", async (req, res) => {
    try {
        if (!(await lotModifiable(req, res, ["brouillon", "soumis"]))) return;
        const decidees = await pool.query(
            "SELECT 1 FROM gestint.corrections WHERE lot = $1 AND statut <> 'en_attente' LIMIT 1", [req.params.uuid]);
        if (decidees.rows.length) return res.status(409).json({ success: false, message: "Des corrections ont déjà été décidées : lot non retirable." });
        await enTransaction(async (client) => {
            await client.query("UPDATE gestint.corrections SET statut = 'retiree', date_decision = now() WHERE lot = $1", [req.params.uuid]);
            await client.query("UPDATE gestint.corrections_lots SET statut = 'abandonne' WHERE uuid_lot = $1", [req.params.uuid]);
        });
        res.json({ success: true, uuid_lot: req.params.uuid });
    } catch (err) {
        sendError(res, "Erreur lors du retrait du lot.", err);
    }
});

// ─── POST /corrections/lots/:uuid/decisions ───────────────────────────────────
// Validation par un cadre (groupes CORRECTIONS_GROUPES_VALIDATEURS, pas l'auteur du lot).
// Corps : { decisions: [{ id_correction, decision: "valider" | "refuser", motif? }] }
//      ou { tout: "valider" | "refuser", motif? } pour toutes les corrections en attente du lot.
// Les corrections validées sont écrites aussitôt (une transaction, un point de sauvegarde par correction) :
// statut appliquee, conflit (la base a changé depuis la proposition) ou echec (refus de la base).
router.post("/lots/:uuid/decisions", async (req, res) => {
    if (!req.droits.peut_valider) return res.status(403).json({ success: false, message: "Validation réservée aux cadres." });
    const corps = req.body || {};
    try {
        const lot = (await pool.query("SELECT auteur, statut FROM gestint.corrections_lots WHERE uuid_lot = $1", [req.params.uuid])).rows[0];
        if (!lot) return res.status(404).json({ success: false, message: "Lot introuvable." });
        if (lot.statut !== "soumis") return res.status(409).json({ success: false, message: `Lot ${lot.statut} : rien à décider.` });
        if (lot.auteur === req.droits.cd_salarie)
            return res.status(403).json({ success: false, message: "Un lot doit être validé par une autre personne que son auteur." });

        const enAttente = (await pool.query(
            "SELECT * FROM gestint.corrections WHERE lot = $1 AND statut = 'en_attente'", [req.params.uuid])).rows;
        const parId = new Map(enAttente.map((k) => [k.id_correction, k]));
        let decisions;
        if (["valider", "refuser"].includes(corps.tout)) {
            decisions = enAttente.map((k) => ({ id_correction: k.id_correction, decision: corps.tout, motif: corps.motif }));
        } else if (Array.isArray(corps.decisions) && corps.decisions.length) {
            const erreurs = [];
            for (const [i, d] of corps.decisions.entries()) {
                if (!parId.has(Number(d?.id_correction))) erreurs.push(`decisions[${i}] : correction inconnue ou déjà décidée`);
                if (!["valider", "refuser"].includes(d?.decision)) erreurs.push(`decisions[${i}] : decision « valider » ou « refuser » attendue`);
            }
            if (erreurs.length) return refuser(res, "Décisions invalides : rien n'a été fait.", erreurs);
            decisions = corps.decisions.map((d) => ({ ...d, id_correction: Number(d.id_correction) }));
        } else {
            return refuser(res, "Aucune décision.", ["decisions : tableau non vide, ou tout : « valider » | « refuser »"]);
        }

        // Passages en projet MFU en dernier : ils suppriment le site, dont les autres corrections du lot
        // (nom, communes…) sont ainsi écrites avant et reprises dans le projet
        decisions.sort((a, b) => estPassagePmfu(parId.get(a.id_correction)) - estPassagePmfu(parId.get(b.id_correction)));
        const bilan = { appliquee: 0, refusee: 0, conflit: 0, echec: 0 };
        await enTransaction(async (client) => {
            for (const d of decisions) {
                const k = parId.get(d.id_correction);
                const { statut, motif } = d.decision === "refuser"
                    ? { statut: "refusee", motif: vide(d.motif) ? null : String(d.motif).trim() }
                    : await appliquerCorrection(client, k, req.droits.cd_salarie);
                bilan[statut]++;
                await client.query(
                    `UPDATE gestint.corrections SET statut = $2, motif = $3, validateur = $4, date_decision = now()
                      WHERE id_correction = $1`, [k.id_correction, statut, motif, req.droits.cd_salarie]);
            }
            await client.query(
                `UPDATE gestint.corrections_lots SET statut = 'traite'
                  WHERE uuid_lot = $1 AND NOT EXISTS (SELECT 1 FROM gestint.corrections WHERE lot = $1 AND statut = 'en_attente')`,
                [req.params.uuid]);
        });
        res.json({ success: true, bilan, lot: await lireLotDetaille(pool, req.params.uuid) });
    } catch (err) {
        sendError(res, "Erreur lors de l'enregistrement des décisions.", err);
    }
});

module.exports = router;
