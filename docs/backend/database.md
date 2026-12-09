# Base de Datos - Atlas API

## Introducción

La API de Atlas utiliza **PostgreSQL** como motor de base de datos relacional, gestionado a través de **Prisma ORM**. Los schemas están organizados en archivos `.prisma` separados por entidad dentro de `src/shared/infrastructure/data/schema/`.

---

## Tecnologías

| Tecnología | Versión | Propósito                                 |
| ---------- | ------- | ----------------------------------------- |
| PostgreSQL | >= 14   | Motor de base de datos relacional         |
| Prisma ORM | latest  | Gestión de schemas, migraciones y cliente |

---

## Estructura de Archivos

```
apps/api/src/shared/infrastructure/data/schema/
├── schema.prisma   # Configuración global (datasource y generator)
├── user.prisma     # Modelo User y enum UserStatus
├── session.prisma  # Modelo Session
└── password-reset.prisma # Modelo PasswordReset
```

---

## Diagrama Entidad-Relación

```mermaid
erDiagram
    User {
        String  id                  PK  "UUID autogenerado"
        String  email               UK  "Único, requerido"
        String  phone               UK  "Único, opcional"
        Boolean is_verified             "Default: false"
        Enum    status                  "Default: INACTIVE"
        String  password                "Hash de la contraseña"
        Int     failed_login_attempts   "Default: 0"
        DateTime created_at             "Default: now()"
        DateTime updated_at             "Default: now()"
    }

    Session {
        String   id              PK  "UUID autogenerado"
        String   user_id         FK  "Referencia a User"
        String   ip_address          "IP de conexión directa"
        String   user_agent          "Opcional"
        DateTime expires_at          "Expiración de sesión"
        DateTime revoked_at          "Opcional"
        DateTime created_at          "Default: now()"
        DateTime updated_at          "Actualización automática"
    }

    PasswordReset {
        String   id              PK  "UUID autogenerado"
        String   user_id         UK, FK
        String   code_digest         "HMAC-SHA256 o NULL"
        DateTime expires_at
        Int      failed_attempts     "Entre 0 y 5"
        DateTime last_issued_at
        DateTime created_at
        DateTime updated_at
    }

    User ||--o{ Session : "1 : N histórica"
    User ||--o| PasswordReset : "0 : 1"
```

---

## Tablas

### `User`

Representa a un usuario registrado en el sistema. Almacena credenciales de acceso, estado de la cuenta y metadatos de seguridad.

| Columna                 | Tipo            | Restricciones      | Default    | Descripción                            |
| ----------------------- | --------------- | ------------------ | ---------- | -------------------------------------- |
| `id`                    | `String (UUID)` | `PK`               | `uuid()`   | Identificador único del usuario        |
| `email`                 | `String`        | `UNIQUE, NOT NULL` | —          | Correo electrónico del usuario         |
| `phone`                 | `String`        | `UNIQUE, NULLABLE` | `NULL`     | Teléfono del usuario                   |
| `is_verified`           | `Boolean`       | `NOT NULL`         | `false`    | Indica si el correo fue verificado     |
| `status`                | `UserStatus`    | `NOT NULL`         | `INACTIVE` | Estado actual de la cuenta             |
| `password`              | `String`        | `NOT NULL`         | —          | Hash de la contraseña                  |
| `failed_login_attempts` | `Int`           | `NOT NULL`         | `0`        | Contador de intentos fallidos de login |
| `created_at`            | `DateTime`      | `NOT NULL`         | `now()`    | Fecha de creación del registro         |
| `updated_at`            | `DateTime`      | `NOT NULL`         | `now()`    | Fecha de última actualización          |

**Relaciones:**

- `sessions` → `Session` (1 a N): Un usuario conserva el historial de sesiones; como máximo una puede permanecer abierta.
- `passwordReset` → `PasswordReset` (0 a 1): puede no tener fila de recuperación y, si la tiene, es única por usuario.

---

### `Session`

Almacena el historial de sesiones de autenticación. Cada login exitoso crea una fila nueva y revoca cualquier fila abierta anterior del mismo usuario.

| Columna      | Tipo            | Restricciones         | Default  | Descripción                                      |
| ------------ | --------------- | --------------------- | -------- | ------------------------------------------------ |
| `id`         | `String (UUID)` | `PK`                  | `uuid()` | Identificador único de la sesión                 |
| `user_id`    | `String`        | `FK, NOT NULL`        | —        | Referencia al usuario dueño de la sesión         |
| `ip_address` | `VarChar(45)`   | `NOT NULL`            | —        | IP de la conexión directa que inició la sesión   |
| `user_agent` | `VarChar(512)`  | `NULLABLE`            | `NULL`   | User-agent normalizado y truncado, no autoritativo |
| `expires_at` | `DateTime`      | `NOT NULL`            | —        | Momento en que deja de estar vigente             |
| `revoked_at` | `DateTime`      | `NULLABLE`            | `NULL`   | Momento de revocación; `NULL` significa abierta  |
| `created_at` | `DateTime`      | `NOT NULL`            | `now()`  | Inicio de la sesión                              |
| `updated_at` | `DateTime`      | `NOT NULL, @updatedAt` | —        | Fecha de última actualización                    |

**Relaciones:**

- `user` → `User` (N a 1): Cada sesión pertenece a exactamente un usuario.
- La FK usa `ON DELETE RESTRICT` para impedir borrar un usuario con historial de sesiones.

Una sesión está **abierta** cuando `revoked_at IS NULL`. Está **vigente** cuando además `expires_at > now()`. Un índice único parcial sobre `user_id WHERE revoked_at IS NULL` impide más de una sesión abierta por usuario; el repositorio también serializa los reemplazos mediante un lock de fila del usuario.

Las sesiones revocadas y sus metadatos de IP y user-agent se retienen indefinidamente. La API no habilita `trust proxy`: obtiene la IP desde `req.ip` para la conexión directa y no confía en `X-Forwarded-For`.

### `PasswordReset`

Representa el estado de recuperación de contraseña de un usuario. La relación es opcional uno a uno: cada usuario puede no tener fila y, cuando la tiene, `user_id` único garantiza como máximo una fila.

| Columna | Tipo | Restricciones | Descripción |
| --- | --- | --- | --- |
| `id` | `String (UUID)` | `PK` | Identificador de la fila de recuperación. |
| `user_id` | `String` | `UNIQUE, FK, NOT NULL` | Usuario dueño. La FK usa `ON DELETE CASCADE` (y `ON UPDATE CASCADE`). |
| `code_digest` | `VarChar(64)` | `NULLABLE` | Huella HMAC-SHA256; nunca se guarda el código original. |
| `expires_at` | `DateTime(3)` | `NOT NULL` | Expiración de la emisión. |
| `failed_attempts` | `Int` | `NOT NULL`, check `0..5` | Errores de validación de un código. |
| `last_issued_at` | `DateTime(3)` | `NOT NULL` | Instante persistido de emisión y de la pausa. |
| `created_at` / `updated_at` | `DateTime(3)` | `NOT NULL` | Auditoría de la fila. |

La migración `20261114164055_password_reset` crea la tabla, declara la unicidad de `user_id` y su FK con borrado en cascada. También elimina y vuelve a crear el índice único parcial de `Session` con el mismo predicado `revoked_at IS NULL`; no cambia la regla de una sesión abierta por usuario. Los checks SQL se definen por separado en `20261115213403_add_password_reset_constraints`, ya que Prisma no los representa:

- `PasswordReset_failed_attempts_range`: `failed_attempts >= 0 AND failed_attempts <= 5`.
- `PasswordReset_expires_after_issue`: `expires_at > last_issued_at`.

La emisión persiste la huella, fechas y contador. Una reemisión reemplaza el digest y los metadatos anteriores solo al confirmar el commit; hasta entonces el estado previo se conserva. La pausa persistida es de 60 segundos y cada emisión expira 15 minutos después de `last_issued_at`. La expiración no elimina la fila: no hay historial ni proceso de limpieza obligatorio porque se conserva como máximo una fila por usuario. El consumo del código y el cambio/reset de contraseña no forman parte del flujo de emisión descrito aquí.

### Configuración de sesiones

`SESSION_TTL_DAYS` es una variable de entorno no secreta que define la expiración de nuevas sesiones. Si no existe usa `30`; solo acepta enteros entre `1` y `90`, inclusive. Un valor vacío o inválido impide iniciar la aplicación explícitamente.

---

## Enums

### `UserStatus`

Define el estado de la cuenta de un usuario.

| Valor      | Descripción                                                   |
| ---------- | ------------------------------------------------------------- |
| `ACTIVE`   | La cuenta está activa y puede iniciar sesión                  |
| `INACTIVE` | La cuenta fue creada pero aún no fue activada                 |
| `BLOCKED`  | La cuenta fue bloqueada (ej. por múltiples intentos fallidos) |

---

## Convenciones

- **Identificadores:** Todos los modelos usan `UUID` generado automáticamente como clave primaria.
- **Nombres de columnas:** Se usa `snake_case` en la base de datos y `camelCase` en el código TypeScript. La correspondencia se declara con `@map` en Prisma.
- **Timestamps:** Todos los modelos incluyen `created_at` y `updated_at` para auditoría.
- **Campos opcionales:** Los campos que pueden ser `NULL` se declaran con `?` en el schema de Prisma.
