> **DRAFT, not in force.** To be completed (`[…]`) and validated by a lawyer before use. Structure: GDPR article 28(3); the source of each clause is given in brackets to make the review easier.

# Data Processing Agreement

_Version: [number, date]_

Between the Customer (the **controller**, or a processor for its own customers) and **[company name, address, registration number]** ("Tickzy", the **processor**). It is part of the [Terms of service](terms-of-service.md) and applies as long as Tickzy holds personal data on the Customer's behalf. Terms have the meaning given in Regulation (EU) 2016/679 ("GDPR").

## 1. What is processed
Subject, duration, nature, purpose, types of data and people concerned are in **annex I**. [Art. 28(3)]

## 2. Instructions
Tickzy processes the data only on the Customer's documented instructions, including for transfers outside the European Economic Area. The instructions are: this agreement, the terms, and what the Customer's users do and set in the service. If a law of the European Union or a member state requires other processing, Tickzy says so beforehand, unless that law forbids it. Tickzy tells the Customer immediately if it believes an instruction infringes data protection law. [28(3)(a) and last paragraph]

Tickzy does not use the data for its own purposes and trains no AI models on it.

## 3. Confidentiality
Only people who need it have access, and they are bound by confidentiality. [28(3)(b)]

## 4. Security
Tickzy applies the measures in **annex II** and may improve them, never lowering the overall level of protection. [28(3)(c), 32]

## 5. Personal data breaches
Tickzy notifies the Customer's administrators by email **without undue delay, and no later than 48 hours** after becoming aware of a breach of their data `[period to be confirmed]`. The notice says, as far as known: what happened, categories and approximate number of people and records, likely consequences, measures taken and proposed, and a contact. What is missing follows as it becomes known. Notifying the authority and the people concerned is the Customer's decision; Tickzy helps. [33(2), 33(3)]

## 6. Subprocessors
1. The Customer gives general authorisation for the companies in **annex III**. [28(2)]
2. Tickzy announces any addition or replacement by email at least **30 days** ahead. The Customer may object within that time, for a reason relating to data protection. If no solution is found, the Customer may end the agreement before the change, without penalty.
3. Tickzy imposes the same data protection obligations on each subprocessor by contract and remains fully liable to the Customer for it. [28(4)]

## 7. Transfers outside the European Economic Area
Tickzy transfers data only to a country covered by an adequacy decision (including the EU-US Data Privacy Framework, for certified companies) or under the standard contractual clauses of Decision (EU) 2021/914. Annex III says which applies. If one basis falls away, Tickzy applies the other or stops the transfer. `[If Tickzy is established outside the EEA: incorporate the clauses, module two and three, between the Customer and Tickzy. United Kingdom and Switzerland: addenda if customers are there.]` [Chapter V]

## 8. Helping the Customer
- **Requests from people.** The service lets administrators find, export, correct and erase a person's data themselves. If a person writes to Tickzy, it forwards the request within 2 working days and does not answer in the Customer's place. [28(3)(e)]
- **Impact assessments, security, consultations.** Tickzy gives the information it has. [28(3)(f)]

## 9. End of processing
The Customer can export the whole workspace at any time. When the workspace is deleted, Tickzy erases the data 14 days later, and backups expire within the following 30 days; until then they are not used except to restore the service, in which case the erasure is applied again. Tickzy confirms the erasure in writing on request. It keeps only what the law requires. [28(3)(g)]

## 10. Checks
Tickzy provides what is needed to show that it meets article 28: this agreement, a description of its measures, results of independent tests where they exist. If that is not enough, the Customer, or an auditor it appoints who is bound by confidentiality and is not a competitor, may audit once a year, with 30 days' notice, during working hours and without access to other customers' data; also after a breach or at an authority's request. Each side bears its own costs `[to be confirmed]`. [28(3)(h)]

## 11. Liability, precedence, law
Liability follows the terms of service, without limiting the rights that the GDPR gives to people. For personal data this agreement prevails over the terms, and the standard contractual clauses prevail over both. Governing law: that of the terms, and in any case that of a member state.

`[Signature blocks, if signed separately.]`

---

## Annex I: the processing
| | |
|---|---|
| **Subject and purpose** | Provide the Tickzy customer support service: receive, store, sort, show and answer requests; measure response times; secure and repair the service |
| **Nature** | Collection, storage, organisation, consultation, transmission, erasure; if turned on, automatic suggestions and summaries by an AI model |
| **Duration** | As long as the workspace exists, then section 9 |
| **People concerned** | The Customer's own customers and contacts, visitors using its chat, members of its team |
| **Data** | Name, email address, Slack identifier and name, identifier supplied by the Customer's website; company, role; messages, files, notes; custom fields the Customer creates; technical data (times, IP address of users) |
| **Sensitive data** | Not intended. People can nevertheless write anything in a message: the Customer does not ask for such data through Tickzy |
| **Location** | European Union, except as stated in annex III |
| **Contact at Tickzy** | [privacy@…] |

## Annex II: security measures
In place today:
- **Separation of customers:** every record belongs to one workspace; the database itself refuses access to any other (forced row-level security), and automated tests check it.
- **Access:** roles by member; sign-in by single-use link, Google or Microsoft, no passwords stored; sessions and tokens stored only as hashes; administrative actions recorded in a log the application cannot alter.
- **Encryption:** in transit everywhere (HTTPS, TLS to the database); at rest at the hosting, database and storage providers `[confirm with each]`; Slack tokens additionally with a key of their own (AES-256-GCM); backups with a key kept off every server.
- **Files:** virus scanning before they can be opened; served from a separate domain through short-lived links.
- **Software:** automated tests, dependency, secret and container image scanning on every change; strict browser content policy, no third-party scripts; limits on request rates; protection of outgoing requests.
- **Resilience:** database history of `[7 days]`, daily encrypted backup kept 30 days, restoration rehearsed automatically on every change; monitoring and alerts day and night.
- **Discretion:** logs and error reports without message content, tokens or request bodies.
- **Procedures:** written ones for incidents, restoration, key changes and data protection requests.

`[State only when true: two-factor authentication on every provider account; independent penetration test (date); SOC 2 or ISO 27001. None of these can be claimed today.]`

## Annex III: subprocessors
The list at [subprocessors.md](subprocessors.md) `[public address]`, as it stands on the date of this agreement.
