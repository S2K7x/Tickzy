# Textes juridiques : à lire avant d'aller voir le juriste

Quatre **brouillons** en anglais (la langue du produit), écrits à partir de ce que l'app fait vraiment. Je ne suis pas juriste : **rien ne doit être publié ni signé avant validation par un professionnel.**

| Texte | À quoi il sert | Quand il le faut |
|---|---|---|
| [Politique de confidentialité](privacy-policy.md) | Informer les utilisateurs (RGPD art. 13) | Avant la première personne extérieure ; exigée aussi par Slack et Google |
| [Conditions d'utilisation](terms-of-service.md) | Contrat avec les entreprises clientes ; section 7 pour les pilotes | Avant le premier pilote |
| [Contrat de sous-traitance (DPA)](dpa.md) | Obligatoire : tu traites les données des clients de tes clients (RGPD art. 28) | Avant le premier pilote |
| [Liste des sous-traitants](subprocessors.md) | Annexe du DPA | En même temps |

> **Ce dépôt GitHub est public.** N'y écris ni adresse personnelle, ni nom de client, ni avis du juriste. Les versions complétées vivent ailleurs, puis sur ton site.

## Ce que toi seul peux compléter
- [ ] **La société** : nom, forme, adresse, numéro d'immatriculation, pays. Presque tout le reste en dépend (droit applicable, autorité, entité d'Anthropic, clauses de transfert).
- [ ] **Trois adresses** : `support@`, `privacy@`, `security@`, et une personne qui les lit.
- [ ] **Postmark** : prendre ou non l'option qui réduit la conservation de 45 à 7 jours. Je la conseille : c'est la seule copie des messages de tes clients stockée aux États-Unis.
- [ ] **Sentry** : durée de conservation selon l'offre (30 ou 90 jours).
- [ ] **Fly.io** : durée de conservation des journaux techniques, à relever une fois le compte ouvert.
- [ ] **Pilotes** : gratuits ou payants, et plafond de responsabilité.

## Contrats à accepter chez tes fournisseurs
Lu sur leurs pages le 2027-01-01 ; à revérifier le jour de la signature.

| Fournisseur | Contrat de sous-traitance | À faire |
|---|---|---|
| Fly.io | **Ne vaut qu'une fois signé** | Le demander sur [fly.io/documents](https://fly.io/documents), le signer, y vérifier les clauses de transfert |
| Sentry | **À accepter** dans le compte | Choisir la région UE à la création : elle ne se change plus |
| Cloudflare | Accepté ou signé avec le contrat principal | Vérifier dans le compte ; conteneurs R2 créés avec la juridiction UE |
| Neon (Databricks) | Inclus dans les conditions | En garder une copie datée |
| Postmark | Inclus dans les conditions | En garder une copie datée |
| Anthropic | Inclus dans les conditions commerciales | Demander l'accord « zéro conservation » avant d'activer l'IA. Sans lui : 30 jours, et jusqu'à 2 ans pour un contenu signalé comme abusif |

## Questions pour le juriste
1. **Slack, stockage.** Les [conditions de l'API](https://slack.com/intl/en-ie/terms-of-service/api) (en vigueur au 10 octobre 2025) permettent de stocker des messages avec l'autorisation explicite de l'organisation qui installe l'app, et au minimum nécessaire. L'interdiction des copies durables vise la « Data Access API » et la « Real-Time Search API », que Tickzy n'utilise pas. L'écran de connexion et la section 4 des conditions recueillent cette autorisation. Est-ce suffisant ? Et pour les membres de l'**autre** entreprise dans un canal partagé ?
2. **Slack, conservation.** Le minimum nécessaire est-il respecté si les messages restent tant que l'espace existe ? Faut-il une durée réglable ? L'export complet de l'espace, qui contient des messages Slack, est-il un « export en masse » soumis à accord ? Les [règles de la Marketplace](https://docs.slack.dev/slack-marketplace/slack-marketplace-app-guidelines-and-requirements/) demandent aussi de ne pas donner accès, pour un Slack gratuit, à des messages de plus de 90 jours. **Tickzy ne le fait pas aujourd'hui.**
3. **Slack, pilotes payants.** La Marketplace est la seule voie de distribution commerciale, mais ses règles permettent de faire payer avant l'approbation quand on vise une inscription. Il faut au moins 10 espaces actifs ou 20 utilisateurs mensuels. Dans quel cadre démarrer les premiers pilotes ?
4. **IA.** Résumer des messages Slack avec un modèle externe, sans entraînement, est-il couvert par la même autorisation ? Quelles mentions au titre du règlement européen sur l'IA ?
5. **États-Unis.** Le cadre UE-États-Unis est contesté devant la Cour de justice (affaire C-703/25 P, pas encore jugée à notre connaissance). Le repli sur les clauses types suffit-il ? Faut-il une analyse d'impact des transferts ?
6. **Responsabilité** : plafond, assurance professionnelle, droit applicable.
7. **Registre des traitements** (RGPD art. 30), mentions légales du site, nécessité d'un délégué à la protection des données.

## Ce que le produit garantit déjà
Les durées et engagements viennent du code. **Si l'un change, le texte doit changer aussi.**

| Engagement | Où c'est réglé |
|---|---|
| Messages bruts gardés 30 jours | `INBOUND_RETENTION_DAYS` |
| Données Slack effacées 30 jours après déconnexion | ADR-044 |
| Espace effacé après 14 jours, effacement réappliqué après restauration | ADR-064, `runbooks/restore.md` |
| Sauvegardes gardées 30 jours | Règle du conteneur R2 (`deployment.md` §1), **à régler par toi** |
| Session de 30 jours au plus, lien de connexion effacé après 1 jour | `modules/auth/service.ts`, migration 0003 |
| E-mails sans traceur | `lib/postmark.ts` |
| IA désactivée par défaut, mots de passe et clés retirés avant l'envoi | ADR-059 |
