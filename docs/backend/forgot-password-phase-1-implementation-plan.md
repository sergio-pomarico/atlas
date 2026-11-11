# Fase 1: contrato HTTP y middlewares reutilizables para forgot-password

## 1. Propósito y estado

Este documento es autocontenido: un agente nuevo puede utilizarlo para implementar **exclusivamente la fase 1**, sin consultar la conversación previa.

**Estado:** plan, no implementación. La creación de este documento no significa que existan los archivos propuestos ni que las comprobaciones hayan pasado.

El objetivo es preparar:

1. El schema compartido del payload.
2. Los códigos de error HTTP que faltan.
3. Un middleware reutilizable de limitación por IP.
4. Un middleware independiente para impedir el almacenamiento en caché.
5. Pruebas del contrato y de la composición con el limitador existente.

**No publicar todavía una ruta que responda `202` sin emitir códigos.** Al finalizar esta fase habrá piezas verificadas para integrarlas posteriormente, no un endpoint de recuperación terminado.

## 2. Decisiones confirmadas

- El alcance de la entrega global es únicamente `POST /api/auth/forgot-password`.
- `reset-password`, cambios de contraseña y revocación de sesiones quedan fuera.
- Se conserva el remitente fijo existente: `codeo <hola@codeo.co>`.
- Los secretos requeridos y el dominio remitente verificado ya están disponibles, según confirmación del usuario. No consultar ni imprimir sus valores para esta fase.
- Reutilizar `PasswordResetRateLimiter`, su Redis y su carga de secretos. No volver a implementar esas piezas.
- Hacer reutilizable el adaptador HTTP, no convertir el limitador de recuperación en un framework genérico.
- Mantener la comparación exacta del correo; no agregar normalización.
- Priorizar integración real para Redis. No recrear la suite unitaria del limitador ni recuperar la prueba aislada de timeout que se descartó previamente.

## 3. Instrucciones para el agente implementador

Antes de editar, leer:

```text
AGENTS.md
apps/api/AGENTS.md
docs/backend/architecture.md
docs/backend/add-new-endpoint-guide.md
docs/backend/testing.md
```

Como referencia funcional más amplia, consultar `docs/backend/password-reset-implementation-plan.md`, pero no ejecutar todas sus fases: parte de su diagnóstico de infraestructura está desactualizado.

Reglas:

1. Inspeccionar `git status --short` y preservar trabajo preexistente.
2. Verificar el estado real antes de crear o sobrescribir archivos.
3. Mantener imports ESM con extensión `.ts` y aliases existentes.
4. Respetar el patrón `Result` del proyecto.
5. No agregar dependencias, migraciones ni consultas de secretos.
6. No modificar servicios existentes para facilitar las pruebas.
7. No ejecutar resets, limpiezas amplias ni `FLUSHALL`.
8. Distinguir comprobaciones aprobadas, fallidas y bloqueadas.
9. Si Build coordina, seguir `AGENTS.md`: coder implementa y verifica; explorer revisa funcionalmente; reviewer audita al finalizar. Las correcciones de reviewer requieren autorización.

Durante la investigación se observaron cambios preexistentes en `apps/api/src/modules/auth/presentation/templates/forgot.html` y un documento amplio sin seguimiento en `docs/backend/password-reset-implementation-plan.md`. Volver a comprobarlo y no alterarlos incidentalmente.

## 4. Línea base relevante

### Ya existe

- `apps/api/src/modules/auth/infrastructure/password-reset-rate-limiter.ts`:
  - `admitForgotIp(ip)` devuelve `Result<Admission, RateLimiterError>`.
  - `Admission` distingue admisión de rechazo con `retryAfterSeconds`.
  - El cupo forgot por IP es 20 admisiones en una ventana móvil de una hora.
  - Redis mantiene los eventos mediante Lua atómico.
  - Los fallos esperados se convierten a `Result.fail`.
- El contenedor auth ya registra ese limitador como singleton.
- `schemaValidation` valida con `safeParse` y delega errores mediante `AppError`.
- `errorMiddleware` conserva el status HTTP y el código de un `AppError`, pero oculta mensaje y descripción para respuestas `>= 500`.
- Las pruebas utilizan Jest ESM, Supertest y Testcontainers.

### Todavía no existe

- El schema de forgot-password.
- `ErrorCode.TOO_MANY_REQUESTS` y `ErrorCode.SERVICE_UNAVAILABLE`.
- Los dos middlewares compartidos propuestos en este documento.
- Una ruta funcional de forgot-password.

No asumir que la infraestructura de código/HMAC o Redis está pendiente por lo que diga el documento amplio.

## 5. Alcance y exclusiones

### Incluido

- Validación del payload y exportación de su tipo.
- Errores compartidos 429/503.
- Middleware HTTP parametrizado mediante una función de admisión por IP.
- Middleware `noStore` independiente.
- Pruebas de ambos middlewares y de su composición con validación y Redis.

### Excluido

- Casos de uso, controlador y registro de la ruta de producción.
- Admisión por correo y consulta de elegibilidad.
- Entidad `User`, modelo `PasswordReset`, repositorios y migraciones.
- Generación, persistencia o envío de códigos.
- Cambios en EmailService, plantilla, remitente o build.
- Demora mínima de cinco segundos y presupuesto del envío.
- Cambios en login, refresh, logout, sesiones o cookies.
- Cambios en `trust proxy` o lectura de `X-Forwarded-For`.
- Cambios en el parser JSON global y en la serialización global de errores.

El resultado de esta fase **no demuestra todavía ausencia de enumeración de cuentas, entrega de correo ni protección completa del endpoint real**.

## 6. Contrato HTTP de referencia

### Solicitud futura

```http
POST /api/auth/forgot-password
Content-Type: application/json
```

```json
{
  "email": "usuario@example.com"
}
```

### Respuesta normal futura

```http
202 Accepted
Cache-Control: no-store
```

```json
{
  "status": "success",
  "message": "If the account is eligible, you will receive a password reset email."
}
```

El `202` genérico, su demora y los escenarios de cuenta inexistente, inelegibilidad, límite por correo o fallo de emisión/envío se implementarán al integrar el caso de uso. No agregar ahora un controlador que simule ese éxito.

### Errores que prepara esta fase

| Condición | HTTP | Cabeceras |
| --- | --- | --- |
| Payload rechazado por Zod | 400 | `Cache-Control: no-store` |
| IP sin cupo | 429 | `Cache-Control: no-store`, `Retry-After` |
| Limitador devuelve fallo | 503 | `Cache-Control: no-store` |

Ejemplo de `429`:

```json
{
  "status": "error",
  "message": "Too many requests",
  "error": {
    "code": "TOO_MANY_REQUESTS",
    "description": "Please try again later"
  }
}
```

Ejemplo de `503`, respetando el middleware de errores actual:

```json
{
  "status": "error",
  "message": "internal server error",
  "error": {
    "code": "SERVICE_UNAVAILABLE",
    "description": "An unexpected error has occurred"
  }
}
```

No modificar el middleware global para mostrar un mensaje especial en el `503`.

## 7. Archivos y capas

| Archivo | Acción | Capa y responsabilidad |
| --- | --- | --- |
| `packages/schemas/lib/auth/forgot-password.ts` | Crear | Contrato de entrada compartido: schema y tipo. |
| `apps/api/src/shared/domain/errors/code.ts` | Ampliar | Dominio compartido: nuevos códigos. |
| `apps/api/src/shared/infrastructure/middlewares/rate-limit-by-ip.ts` | Crear | Adaptador HTTP compartido: IP y traducción de admisión a HTTP. |
| `apps/api/src/shared/infrastructure/middlewares/no-store.ts` | Crear | Adaptador HTTP compartido: cabecera de caché. |
| `apps/api/src/modules/auth/presentation/__test__/forgot-password-http-contract.test.ts` | Crear | Contrato del schema y composición HTTP de forgot con admisión controlada. |
| `apps/api/src/shared/infrastructure/middlewares/__test__/rate-limit-by-ip.test.ts` | Crear | Contrato reutilizable del adaptador. |
| `apps/api/src/shared/infrastructure/middlewares/__test__/no-store.test.ts` | Crear | Comportamiento independiente de la cabecera. |
| `apps/api/src/modules/auth/presentation/__test__/forgot-password-rate-limit.integration.test.ts` | Crear | Composición HTTP con el limitador auth y Redis reales. |

Los archivos compartidos de producción no deben importar nada de `@modules/auth/*`. El test de integración que utiliza `PasswordResetRateLimiter` se ubica en auth, no convierte a shared en dependiente de auth.

No crear un contrato compartido adicional, clase base ni registro genérico de políticas: el tipo pequeño de admisión puede vivir junto a la factory del middleware.

## 8. Paso 1: crear el schema

Archivo: `packages/schemas/lib/auth/forgot-password.ts`.

```ts
import { z } from "zod";

export const forgotPasswordSchema = z.object({
  email: z.email(),
});

export type ForgotPasswordPayload =
  z.infer<typeof forgotPasswordSchema>;
```

Reglas:

- No agregar `.trim()`, `.toLowerCase()` ni búsqueda insensible a mayúsculas.
- No agregar `.strict()`: mantener el comportamiento de `z.object` que utiliza login.
- No consultar cuentas desde el schema.
- No duplicar el tipo del payload manualmente.
- No cambiar `schemaValidation` para reemplazar `req.body`.

El validador actual comprueba el payload, pero no asigna el resultado parseado a `req.body`. Como el schema no transforma datos, eso no requiere una corrección global. Los consumidores futuros deben leer exclusivamente los campos esperados, no propagar el objeto completo.

Casos mínimos:

```ts
expect(
  forgotPasswordSchema.parse({ email: "Usuario@example.com" }).email
).toBe("Usuario@example.com");

expect(
  forgotPasswordSchema.safeParse({ email: " usuario@example.com " }).success
).toBe(false);

expect(forgotPasswordSchema.safeParse({}).success).toBe(false);
expect(forgotPasswordSchema.safeParse({ email: null }).success).toBe(false);
expect(forgotPasswordSchema.safeParse({ email: 123 }).success).toBe(false);
```

Usar el runner del API para los tests que importan este schema; no agregar un nuevo runner al paquete de schemas.

## 9. Paso 2: ampliar códigos compartidos

Archivo: `apps/api/src/shared/domain/errors/code.ts`.

Agregar al objeto existente, sin eliminar sus miembros:

```ts
TOO_MANY_REQUESTS: "TOO_MANY_REQUESTS", // 429
SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE", // 503
```

El tipo `ErrorCode` ya se deriva del objeto y se ampliará automáticamente.

**No agregar estos errores al catálogo de `AuthenticationError`.** Son errores genéricos del adaptador HTTP reutilizable. Utilizar `AppError`, igual que hace el middleware compartido de validación.

## 10. Paso 3: crear `rateLimitByIp`

Archivo: `apps/api/src/shared/infrastructure/middlewares/rate-limit-by-ip.ts`.

Implementación de referencia:

```ts
import AppError from "@shared/domain/errors/app.ts";
import { ErrorCode } from "@shared/domain/errors/code.ts";
import type { Result } from "@shared/domain/result.ts";
import type { RequestHandler } from "express";

export type IpRateLimitAdmission =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export type AdmitIp = (
  ip: string
) => Promise<Result<IpRateLimitAdmission, Error>>;

export function rateLimitByIp(admit: AdmitIp): RequestHandler {
  return async (req, res, next) => {
    const result = await admit(req.ip ?? "unknown");

    if (!result.isSuccess) {
      next(
        new AppError(
          "Service temporarily unavailable",
          "Please try again later",
          ErrorCode.SERVICE_UNAVAILABLE,
          "error",
          503
        )
      );
      return;
    }

    const admission = result.getData();

    if (!admission.allowed) {
      res.setHeader("Retry-After", String(admission.retryAfterSeconds));
      next(
        new AppError(
          "Too many requests",
          "Please try again later",
          ErrorCode.TOO_MANY_REQUESTS,
          "error",
          429
        )
      );
      return;
    }

    next();
  };
}
```

### Contrato del callback

- Recibe únicamente una IP; no recibe Express, correo ni payload.
- Devuelve un `Result` con una decisión de admisión.
- En un rechazo, entrega segundos positivos y ya redondeados.
- Convierte los fallos esperados de su infraestructura en `Result.fail`.
- No incluye información privada en la respuesta pública.

El `Admission` y `RateLimiterError` existentes son compatibles estructuralmente con este contrato. No cambiar sus tipos ni forzar casts para conectarlos; verificar la asignación con TypeScript.

Una excepción o promesa rechazada inesperada del callback se delega al error handler mediante Express 5 y produce el error interno existente. No tratar ese defecto de programación como una admisión ni afirmar que todos los rechazos arbitrarios se convierten a `503`. La indisponibilidad esperada del limitador actual ya se representa como `Result.fail` y sí termina en `503`.

### Qué no debe hacer este middleware

- No calcular límites, ventanas, hashes o claves.
- No abrir conexiones Redis ni consultar secretos.
- No leer `X-Forwarded-For`.
- No habilitar `trust proxy`.
- No modificar el body ni consultar la base de datos.
- No devolver reservas ni reintentar la admisión.
- No iniciar timers para calcular de nuevo `Retry-After`.
- No agregar configuración especulativa para usuarios, tenants u otras dimensiones.

Usar una función factory, no una clase injectable: no hay necesidad de un binding de Inversify para este adaptador.

## 11. Paso 4: crear `noStore`

Archivo: `apps/api/src/shared/infrastructure/middlewares/no-store.ts`.

```ts
import type { RequestHandler } from "express";

export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};
```

Mantenerlo independiente de `rateLimitByIp`: un endpoint limitado puede ser cacheable y un endpoint sensible puede requerir `no-store` sin limitación.

No agregar políticas de caché configurables ni modificar los headers globales de toda la aplicación.

## 12. Paso 5: probar la composición HTTP sin publicar el endpoint

### Harness de prueba

Usar una aplicación Express aislada; no instanciar `Server`, `AuthRoutes` ni los contenedores de producción para estos tests.

Ejemplo de helper local al archivo de pruebas:

```ts
import { forgotPasswordSchema } from "@atlas/schemas/lib/auth/forgot-password.ts";
import errorMiddleware from "@shared/infrastructure/middlewares/error.ts";
import { noStore } from "@shared/infrastructure/middlewares/no-store.ts";
import {
  type AdmitIp,
  rateLimitByIp,
} from "@shared/infrastructure/middlewares/rate-limit-by-ip.ts";
import { schemaValidation } from "@shared/infrastructure/middlewares/validation.ts";
import express from "express";

function createContractApp(admit: AdmitIp) {
  const app = express();
  app.use(express.json());

  app.post(
    "/api/auth/forgot-password",
    noStore,
    rateLimitByIp(admit),
    schemaValidation(forgotPasswordSchema),
    (_req, res) => {
      res.status(204).end();
    }
  );

  app.use(errorMiddleware);
  return app;
}
```

El `204` es un centinela **exclusivo de pruebas** que demuestra que se llegó al final del pipeline. No es la respuesta futura del endpoint ni un reemplazo del caso de uso.

Ejemplo de prueba del orden de evaluación:

```ts
import { expect, it, jest } from "@jest/globals";
import type { AdmitIp } from "@shared/infrastructure/middlewares/rate-limit-by-ip.ts";
import { Result } from "@shared/domain/result.ts";
import request from "supertest";

it("rechaza por IP antes de validar el payload", async () => {
  const admit = jest.fn<AdmitIp>();
  admit.mockResolvedValue(
    Result.success({ allowed: false, retryAfterSeconds: 42 })
  );

  const response = await request(createContractApp(admit))
    .post("/api/auth/forgot-password")
    .send({ email: "invalid" });

  expect(response.status).toBe(429);
  expect(response.headers["retry-after"]).toBe("42");
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body.error.code).toBe("TOO_MANY_REQUESTS");
  expect(admit).toHaveBeenCalledTimes(1);
});
```

Los ejemplos son fragmentos para sus archivos correspondientes, no instrucciones para duplicar imports o helpers. Ajustar el formato al estilo del repositorio.

### Matriz del adaptador compartido

En `rate-limit-by-ip.test.ts`, verificar:

1. Admisión permitida: llama a `next` una vez, sin error.
2. Admisión rechazada: delega un `AppError` 429 y no continúa al handler.
3. Copia `retryAfterSeconds` a `Retry-After` sin recalcularlo.
4. `Result.fail`: delega `AppError` 503 y no continúa.
5. Un mensaje privado dentro del error del callback no aparece en el cuerpo HTTP.
6. Obtiene la IP de `req.ip`, no de headers controlados por el cliente.
7. Si `req.ip` es `undefined`, pasa exactamente `"unknown"` al callback.
8. Un rechazo inesperado del callback termina en el error interno 500 existente, sin filtrar su mensaje y sin ejecutar el handler.

Para el caso de IP ausente puede invocarse el middleware con un request mínimo de prueba, porque un socket real de Supertest normalmente proporciona una IP. Limitar ese doble a este caso; no simular Redis para volver a probar sus políticas.

### Matriz de `noStore`

En `no-store.test.ts`, verificar:

- Establece exactamente `Cache-Control: no-store` y permite continuar.
- Sustituye una cabecera cacheable previamente establecida.
- La cabecera permanece si un middleware posterior delega un error.
- Puede utilizarse sin `rateLimitByIp`.

### Matriz del contrato forgot

En `forgot-password-http-contract.test.ts`, verificar:

| Entrada/admisión | Resultado |
| --- | --- |
| Email válido, IP admitida | Llega al centinela 204. |
| Email ausente, nulo, numérico o inválido, IP admitida | 400 por validación. |
| Email con mayúsculas | Se conserva exactamente. |
| Email con espacios externos | 400, sin normalizar. |
| Payload inválido e IP rechazada | 429, no 400. |
| Payload inválido y limitador indisponible | 503, no 400. |
| Error Zod después de admisión | La función de admisión ya se llamó. |
| Errores 400/429/503 | Todos conservan `no-store`. |

Los dobles controlados aquí prueban la adaptación HTTP, no la corrección de Lua. Evitar duplicar exhaustivamente el mismo escenario entre las suites de shared y auth: shared prueba la traducción; auth prueba su posición respecto al schema y la semántica del correo.

## 13. Paso 6: integración HTTP con Redis real

Archivo: `apps/api/src/modules/auth/presentation/__test__/forgot-password-rate-limit.integration.test.ts`.

Reutilizar `startRedisTestService` de `apps/api/helpers/test/redis.ts` y construir el limitador sin contenedores de producción:

```ts
import { PasswordResetRateLimiter } from
  "@modules/auth/infrastructure/password-reset-rate-limiter.ts";

const testKey = "ab".repeat(32);
const limiter = new PasswordResetRateLimiter(redis.redisService, {
  getSecret: async () => ({ secretValue: testKey }) as never,
});

const app = createContractApp((ip) => limiter.admitForgotIp(ip));
```

`redis` representa el resultado del helper iniciado en `beforeAll`. El cast de la respuesta del secret manager sigue el estilo existente de fixtures; mantenerlo acotado a tests. No usar secretos de Infisical reales.

Mantener el harness local a esta suite si es pequeño. No crear un helper compartido de pruebas con configuración compleja solo para evitar unas pocas líneas.

Escenarios obligatorios:

1. **Umbral conectado a HTTP:** 20 solicitudes válidas terminan en el centinela; la 21 responde 429 con `Retry-After` positivo.
2. **La validación consume admisiones:** 20 solicitudes con JSON bien formado pero correo inválido responden 400; la siguiente responde 429.
3. **Headers no eluden el cupo:** cambiar `X-Forwarded-For` entre solicitudes no proporciona cupos nuevos con `trust proxy` desactivado.
4. **Redis indisponible:** usar una conexión dedicada, desconectarla y comprobar 503 sin llegar al centinela.
5. **No-store:** presente en las respuestas 429/503 de esta composición real.

Aislamiento y limpieza:

- Usar un contenedor Redis exclusivo para la suite.
- Limpiar solo las claves de prueba relevantes entre escenarios.
- Como Supertest suele compartir IP, capturar el valor que recibe el callback para derivar su clave de prueba; no asumir IPv4 frente a IPv6.
- Seguir el patrón HMAC de claves de la suite existente del limitador si se necesita borrar la clave concreta. Ese conocimiento puede existir en el test de integración, no en el middleware genérico.
- Cerrar conexiones dedicadas y detener el contenedor en `afterAll`, incluso si falla una aserción.
- No usar `FLUSHALL`, servicios Redis compartidos ni esperas reales de una hora.

No repetir aquí ventanas móviles, concurrencia de Lua, límites por correo, caché del secreto o rechazo sin extensión de TTL: ya corresponden a la integración existente del limitador. No modificar esa implementación para que el test sea más fácil.

## 14. Integración posterior: ejemplo, no edición autorizada en esta fase

Cuando exista el caso de uso y controlador reales, la ruta podrá componer las piezas así:

```ts
const limiter = container.get<PasswordResetRateLimiter>(
  "PasswordResetRateLimiter"
);

const forgotIpLimit = rateLimitByIp(
  (ip) => limiter.admitForgotIp(ip)
);

this.router.post(
  "/forgot-password",
  noStore,
  forgotIpLimit,
  schemaValidation(forgotPasswordSchema),
  this.controller.forgotPassword
);
```

Crear la factory una vez durante la configuración, no dentro de cada request. Pasar un callback mantiene el contexto del limitador; no pasar su método sin enlazarlo.

En esta fase **no editar** `route.ts`, `controller.ts` ni los contenedores para añadir esa ruta. No hace falta registrar las funciones compartidas en Inversify.

El límite por correo se reservará posteriormente en aplicación, después del schema y antes de consultar la cuenta; no incorporarlo a la factory genérica por IP.

### Límite conocido: errores anteriores al router

El servidor actual registra `express.json()` antes de las rutas. Un JSON sintácticamente inválido puede fallar antes de los middlewares de ruta y no recibir estas protecciones. El mismo límite aplica al harness que registra el parser primero.

Por tanto:

- Los tests de 400 de esta fase utilizan JSON válido rechazado por Zod.
- No afirmar que `no-store` ni la admisión IP cubren errores del parser global.
- No cambiar el parser o el tratamiento global de errores como parte de esta fase.
- Al integrar el endpoint real en la fase 4, colocar la protección necesaria antes del parser para este flujo y verificar la traducción de JSON malformado con el servidor real, sin alterar incidentalmente los demás endpoints.

Esta es una dependencia técnica identificada para la integración, no una garantía ya satisfecha.

## 15. Paso 7: verificación

No ejecutar migraciones: esta fase no modifica persistencia.

Primero, ejecutar únicamente los tests nuevos desde la raíz:

```bash
pnpm --filter @atlas/api test --runInBand --runTestsByPath src/shared/infrastructure/middlewares/__test__/rate-limit-by-ip.test.ts src/shared/infrastructure/middlewares/__test__/no-store.test.ts src/modules/auth/presentation/__test__/forgot-password-http-contract.test.ts src/modules/auth/presentation/__test__/forgot-password-rate-limit.integration.test.ts
```

Comprobar que el script actual reenvía los argumentos a Jest y ajustar la sintaxis si cambió; no invocar un runner distinto para eludir la configuración del API.

Después:

```bash
pnpm --filter @atlas/api type-check
```

```bash
pnpm --filter @atlas/api test --runInBand
```

```bash
pnpm run check
```

Al terminar, inspeccionar:

```bash
git diff --check
```

```bash
git status --short
```

Si Docker no está disponible, reportar la integración bloqueada; no presentarla como aprobada ni sustituirla por un mock y afirmar equivalencia. Si el check global falla por problemas ajenos, separar esos fallos y no arreglar archivos fuera del alcance.

## 16. Criterios de aceptación de la fase 1

- [ ] Existe `forgotPasswordSchema` y exporta `ForgotPasswordPayload`.
- [ ] No hay normalización de identidad del correo.
- [ ] Se agregaron únicamente los códigos compartidos 429/503 necesarios.
- [ ] Existe una factory `rateLimitByIp` reutilizable sin imports de auth, Redis o secretos.
- [ ] Su callback recibe `req.ip ?? "unknown"`.
- [ ] Admisión permite continuar; rechazo produce 429; fallo esperado produce 503.
- [ ] `Retry-After` conserva los segundos que proporciona el limitador.
- [ ] Existe un `noStore` independiente y probado.
- [ ] El middleware no consulta cuentas, altera payloads ni devuelve reservas.
- [ ] Se demuestra IP → validación del schema en los tests HTTP.
- [ ] La composición con Redis real demuestra consumo de cupo aun con errores Zod.
- [ ] Cambiar `X-Forwarded-For` no elude el cupo.
- [ ] Se mantienen los mensajes genéricos existentes para errores internos.
- [ ] No se modificaron `PasswordResetRateLimiter`, su DI ni su política.
- [ ] No se crearon factories auth para errores genéricos ni una clase auth-specific de middleware.
- [ ] No se publicó una ruta ficticia que responda 202/204 en producción.
- [ ] Se distingue explícitamente la cobertura del schema de la del parser JSON.
- [ ] No hay cambios en base de datos, correo, login o sesiones.
- [ ] Se completaron verificaciones y revisiones, o se reportaron sus bloqueos sin declararlas aprobadas.

## 17. Formato de entrega del implementador

```text
1. Piezas implementadas de fase 1.
2. Archivos creados y modificados.
3. Cómo se reutiliza el middleware sin depender de auth.
4. Pruebas HTTP y de Redis ejecutadas, con resultados.
5. Resultado de tipos, checks y suite API.
6. Resultado de revisión funcional y auditoría final.
7. Bloqueos, fallos preexistentes y límites de cobertura.
8. Recordatorio: el endpoint funcional sigue pendiente de fases posteriores.
```

No considerar terminada la fase si falta su integración Redis obligatoria o una revisión requerida. No confundir la finalización de la fase con la implementación completa de forgot-password.
