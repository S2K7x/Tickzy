# Kit client pilote (T-607)

Pour accompagner les cinq premières équipes, de la première prise de contact au bilan.

| Document | Pour qui |
|---|---|
| Cette page | Toi : déroulé, suivi, décision |
| [Entretiens](interviews.md) | Toi : quoi demander, et comment l'écouter |
| [Messages](messages.md) | À copier, en français et en anglais |
| [Welcome guide](welcome-guide.md) | Le client, en anglais comme l'app |

> **Ce dépôt est public.** Noms, notes d'entretien et tableau de suivi vont dans un document privé, jamais ici.

## Qui choisir
Une équipe B2B SaaS de 3 à 30 personnes au support, qui répond à ses clients dans des canaux Slack partagés **et** par e-mail, avec une personne qui peut décider et une qui répond tous les jours.

À éviter pour commencer : données de santé ou bancaires, support vital jour et nuit, ou besoin immédiat de ce qui n'existe pas encore (voir la fin du [guide](welcome-guide.md)).

**Commence par un seul client, pendant une semaine.** Les quatre autres suivent une fois ses problèmes corrigés.

## Avant d'inviter quelqu'un
- [ ] Production en ligne, sauvegarde restaurée une fois, alerte reçue sur ton téléphone ([liste](../operations/mise-en-production.md)).
- [ ] Conditions, politique de confidentialité et DPA validés et publiés ([textes](../legal/README.md)).
- [ ] Canal Slack : avis du juriste reçu. Sinon, commence **par l'e-mail et le chat seulement**.
- [ ] `support@` renvoyé vers **ton propre espace Tickzy** : tu utilises ton produit, et tu vois les pannes en premier.
- [ ] Parcours complet fait par toi, dans un espace neuf, avec le guide sous les yeux.

## Déroulé pour chaque équipe
| Quand | Quoi | Durée |
|---|---|---|
| J-14 | Entretien de découverte : leurs problèmes, pas ta démo | 30 min |
| J-7 | Invitation, conditions et DPA acceptés | |
| **J0** | Installation ensemble en visio, le guide à l'écran. Le but : **un vrai message client reçu et répondu** avant de raccrocher | 45 min |
| J+1 | Petit message : tout arrive bien ? Contrôle « messages perdus » ci-dessous | 5 min |
| Chaque semaine | Point avec la personne qui répond, pas seulement la responsable | 20 min |
| J+14 | Bilan, et la question qui compte : continuer, et à quel prix ? | 45 min |

Garde leur ancienne adresse et leur ancien outil actifs pendant tout le pilote.

## Ce qu'on mesure
| Critère de réussite (stratégie §7) | Où le lire |
|---|---|
| Utilisé chaque jour ouvré pendant 2 semaines | Overview › Performance de leur espace, avec eux : tickets et réponses par jour |
| **Aucun message perdu** | Contrôle ci-dessous |
| Message Slack visible en moins de 5 s (95 % des cas) | Alertes et Grafana (`slo.md`) |
| Vitesse notée 8/10 ou plus | Question du point hebdomadaire |
| ~~30 % des réponses partent d'un brouillon IA~~ | **Pas mesurable** : les brouillons IA n'existent pas encore (T-505) |

Ajoute une mesure simple : le temps entre la création de l'espace et la première réponse envoyée à un client. Objectif : moins de 30 minutes.

**Contrôle « messages perdus »**, à J+1 puis chaque semaine. Le client compte les e-mails reçus la veille dans sa boîte d'origine, et les compare aux messages reçus dans Tickzy. Regarde aussi `inbound_failed_last_hour` dans les alertes. Un seul écart se traite comme un incident ([runbook](../operations/runbooks/incident.md)).

Ne consulte pas le contenu de leurs messages pour mesurer : le DPA ne le prévoit pas. Demande-leur, ou regarde l'écran avec eux.

## Suivi, dans ton document privé
| Équipe | Contact | Étape | Installée le | Canaux | Dernier point | Note vitesse | Bloquant n° 1 | Prochaine action |
|---|---|---|---|---|---|---|---|---|
| | | | | | | | | |

Une ligne par retour :

| Date | Équipe | Ce qu'ils faisaient | Leurs mots exacts | Gravité | Déjà demandé par | Suite donnée |
|---|---|---|---|---|---|---|
| | | | | | | |

| Gravité | Exemple | Réponse |
|---|---|---|
| **1** | Message perdu, envoyé à la mauvaise personne, données visibles par un autre | Tout arrêter, les prévenir, runbook incident |
| **2** | Ils ne peuvent plus répondre à leurs clients | Le jour même |
| **3** | Gênant, mais ils font autrement | Dans les deux semaines, ou un non expliqué |
| **4** | Idée | Noter. Construire quand **trois équipes** butent sur le même problème |

Chaque vendredi : les trois problèmes les plus fréquents, celui à corriger la semaine suivante, et un message aux équipes concernées quand c'est fait. Tu peux me donner ces retours **sans noms de personnes ni de clients** ; j'en fais des tâches dans le backlog.

## Décider à la fin
| Constat après cinq équipes | Décision |
|---|---|
| Trois ou plus l'utilisent chaque jour et acceptent de payer | Ouvrir plus largement |
| Elles l'utilisent, mais ne paieraient pas | Revoir la cible ou le prix avant de construire plus |
| Elles reviennent à leur ancien outil | Comprendre pourquoi, et corriger cela seulement |
| Un problème de gravité 1 dans les deux dernières semaines | Ne pas ouvrir |

« C'est super » ne compte pas. Ce qui compte : l'usage quotidien, une carte bancaire, ou une recommandation à un collègue.
