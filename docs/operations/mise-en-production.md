# Mise en production : ta liste

Tout ce que je pouvais construire et tester sans tes comptes est fait. Voici ce que toi seul peux faire, dans l'ordre. Le détail technique est dans [`deployment.md`](deployment.md) ; les réglages précis (noms, commandes) y sont prêts à copier.

## Étape 1 — Décider et relire (1 à 2 h)
- [ ] Relire la [pull request 2](https://github.com/S2K7x/Tickzy/pull/2), surtout : suppression et export des données (ADR-064), migrations 0039 à 0042, secrets et rôles de base (ADR-065).
- [ ] Valider les choix par défaut :
  - hébergement à **Francfort** (l'ADR-016 disait États-Unis d'abord) ;
  - suppression d'un espace effective après **14 jours** ;
  - sauvegardes gardées **30 jours** ;
  - objectif de disponibilité **99,9 %** (`slo.md`).
- [ ] Dire oui ou non au nom de cookie `__Host-` ([revue de sécurité](../security/security-review.md), recommandation 1). À faire avant les premiers clients, sinon tout le monde devra se reconnecter.
- [ ] GitGuardian : marquer l'alerte de la PR 2 comme faux positif (mot de passe local d'exemple).

## Étape 2 — Comptes et domaines
- [ ] **3 domaines distincts** : application, fichiers, widget. Trois noms différents, pas des sous-domaines du même.
- [ ] **Fly.io** : organisation, carte bancaire, double authentification.
- [ ] **Neon** : un projet *staging* et un projet *production*, Francfort, Postgres 17, historique de 7 jours ou plus.
- [ ] **Cloudflare R2** : un espace pour les fichiers, un autre pour les sauvegardes (avec verrou de 30 jours). À la création, choisir **la juridiction « European Union »** : impossible à changer ensuite.
- [ ] **Postmark** : serveur, domaine d'envoi vérifié (DKIM, Return-Path), domaine de réception, webhooks. Le compte doit être approuvé par Postmark : compte un ou deux jours. Les e-mails y restent 45 jours **aux États-Unis** ; une option payante réduit à 7 jours, je la conseille.
- [ ] **Google** et **Microsoft** : applications de connexion (`sign-in-providers.md`).
- [ ] **Sentry** (région UE, à choisir à la création ; accepter le contrat de sous-traitance) et une règle d'alerte vers ton e-mail et ton téléphone.
- [ ] **Surveillance externe** de `https://<app>/readyz` chaque minute (Better Stack, UptimeRobot…). Obligatoire : Tickzy ne peut pas signaler sa propre panne.
- [ ] **Slack** : créer l'application (`slack-app.md`). Ne pas l'ouvrir au public avant l'avis juridique.

## Étape 3 — Clé de sauvegarde
- [ ] Sur ton ordinateur : `age-keygen -o tickzy-backup.key`. Deux copies hors ligne. Clé perdue = sauvegardes inutilisables. Ne me l'envoie pas et ne la mets sur aucun serveur.

## Étape 4 — Staging
- [ ] Créer les applications Fly, saisir les secrets, puis les variables et environnements GitHub (`deployment.md` §2 à §4).
- [ ] Lancer le premier déploiement et suivre les contrôles de `deployment.md` §5. **C'est la première fois que tout cela tourne chez Fly, Neon et R2** : attends-toi à un ou deux réglages à corriger, je peux t'aider pas à pas.
- [ ] Restauration réelle dans une base Neon vide (`runbooks/restore.md`). Condition pour passer en production.

## Étape 5 — Juridique
Les **brouillons sont prêts** : [`docs/legal/`](../legal/README.md). Commence cette étape tôt, c'est souvent la plus longue.
- [ ] Compléter les `[…]`, puis faire valider les quatre textes par un juriste.
- [ ] Les publier sur ton site.
- [ ] Signer le contrat de sous-traitance de Fly.io et accepter celui de Sentry ; garder une copie des autres.
- [ ] Adresse de support et adresse de sécurité.
- [ ] Avis juridique sur les conditions de l'API Slack (questions prêtes dans la même page).
- [ ] IA : la laisser désactivée tant que les conditions « zéro conservation » ne sont pas signées.

## Étape 6 — Production
- [ ] Mêmes étapes que staging, avec validation manuelle sur GitHub.
- [ ] Première sauvegarde réussie, alerte de test reçue sur ton téléphone.
- [ ] Activer les mises à jour de sécurité ([deux réglages GitHub](security-updates.md)).
- [ ] Inviter le premier client pilote, avec le [kit pilote](../pilot/README.md).
