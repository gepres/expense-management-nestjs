# AGENTS.md

Reglas para agentes de código (Codex, Claude Code u otros) en la API de Gastos.
Las convenciones técnicas están en `CLAUDE.md`. Léelo antes de cambiar código.

## Despliegues: solo desde commits

1. **Nada llega a producción sin un commit pusheado.** Antes de publicar, el cambio
   está en una rama con PR y `git status` está limpio, salvo archivos locales ignorados.
2. **Cada despliegue referencia su SHA.** En la tarjeta de Foundry vincula el commit o
   el PR con `link_repo` y escribe en el avance el SHA y el id del despliegue de Vercel.
3. **`main` despliega solo.** Vercel está conectado a este repositorio: cada push a `main`
   crea un despliegue de producción y cada rama, uno de preview. No hagas push directo a
   `main`: integra por PR.
4. **Despliegue manual, solo en urgencias:** `vercel --prod` desde un checkout limpio del
   SHA que se publica. Nunca desde una copia preparada fuera del repositorio.
5. **Configuración:** lo que no es secreto (`WHATSAPP_PROVIDER`, audiencia y sujeto OIDC del
   cron) va en `vercel.json` y se versiona. Los secretos van solo en el panel de Vercel.
6. **Biblioteca de IA:** `@gastos/expense-ai` se instala desde `vendor/*.tgz`. Al cambiarla,
   ejecuta `npm run verify:consumers` en `gastos-expense-ai` y commitea en los dos
   consumidores el mismo tarball y su lockfile.
7. **Servicios externos** (Meta, Twilio, Cloud Scheduler, variables de Vercel): no se apagan
   ni se cambian sin una decisión registrada y aceptada por una persona.

## Tablero (Foundry · tablero GIYC)

- Un cambio, una tarjeta. El trabajo que queda fuera del alcance de una tarjeta va en una
  tarjeta nueva, no en los comentarios de otra.
- Las decisiones (atrasos, proveedores, modelos, apagar un servicio) se registran con
  `record_decision`. Las que afectan a producción esperan a que una persona las acepte.
- `done` lo decide una persona.
