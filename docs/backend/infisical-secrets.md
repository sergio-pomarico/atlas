# Secret Management con Infisical

Este proyecto utiliza [Infisical](https://infisical.com/) como plataforma centralizada para la gestión de secretos (claves de API, credenciales de base de datos, configuraciones, etc.). Esto nos permite mantener un entorno seguro y evitar exponer información sensible en el código o en archivos `.env` locales más de lo estrictamente necesario.

## ⚙️ Configuración Inicial

Para que tu aplicación pueda comunicarse con Infisical, necesitas definir únicamente dos variables en el archivo `.env` de tu proyecto (por ejemplo, en `apps/api/.env`):

```env
SECRET_MANAGER_TOKEN="tu_infisical_access_token"
INFISICAL_PROJECT_ID="el_id_de_tu_proyecto"
```

Estas variables permiten al SDK de Infisical autenticarse y extraer los secretos correctos del entorno en el que esté ejecutándose la aplicación (dev, prod, etc., definido por la variable `NODE_ENV`).

Las variables de configuración no secretas no necesitan almacenarse en Infisical. Por ejemplo, `CORS_ORIGIN` puede definirse directamente en el entorno del proceso.

---

## 💻 Uso de Secretos en el Código

Para obtener secretos en el código fuente de la aplicación, el proyecto provee un servicio Singleton llamado `SecretManagerService`.

**Ubicación:** `apps/api/src/shared/infrastructure/services/secret-manager.ts`

### Ejemplo de uso

Para obtener un secreto, obtén la instancia del servicio y llama al método `getSecret(key)`:

```typescript
import { SecretManagerService } from "@shared/infrastructure/services/secret-manager.ts";

async function doSomethingWithSecret(useSecret: (value: string) => void) {
  const secretService = SecretManagerService.getInstance();

  // Consume el secreto sin imprimir ni registrar su valor.
  const { secretValue } = await secretService.getSecret("API_KEY");
  useSecret(secretValue);
}
```

No imprimas `secretValue`, tokens, URLs de conexión ni otros valores secretos en logs, consola, errores o documentación.

> **Nota:** El servicio lee automáticamente el entorno actual a partir de `NODE_ENV` (ej. "dev", "prod") para extraer los valores correspondientes del entorno en Infisical.

---

## Secretos y configuración de servicios backend

| Nombre | Forma y uso |
| --- | --- |
| `DATABASE_URL` | URL secreta para Prisma. Los scripts `db:*` aceptan `DATABASE_URL` ya presente en el entorno; de lo contrario, leen la configuración de Infisical (`SECRET_MANAGER_TOKEN` e `INFISICAL_PROJECT_ID`) desde `apps/api/.env` y cargan el secreto. |
| `REDIS_URL` | URL secreta obtenida de Infisical. Al leerla desde Infisical, solo se acepta el protocolo `rediss:`. La conexión explícita utilizada por tests acepta `redis:` o `rediss:`; `redis:` se usa para Redis aislado de test. |
| `RESEND_API_KEY` | Se obtiene desde `secretValue`, que debe ser una cadena no vacía (también se rechazan valores solo de espacios). |
| `PASSWORD_RESET_HMAC_KEY` | Se obtiene desde `secretValue`; debe representar exactamente 32 bytes como 64 caracteres hexadecimales. Se usa para digests de códigos y para el namespace HMAC de las cuotas. |

Prisma obtiene `DATABASE_URL` al inicializar su cliente, Redis obtiene y valida `REDIS_URL` al conectarse y `EmailService.initialize()` obtiene `RESEND_API_KEY`. La clave HMAC, en cambio, se carga perezosamente por sus consumidores. Cada consumidor mantiene su propia caché en memoria del proceso hasta que este se reinicia.

Rotar `PASSWORD_RESET_HMAC_KEY` puede invalidar digests pendientes y cambiar el namespace HMAC de las cuotas Redis.

---

## 🗄️ Prisma y Base de Datos (`DATABASE_URL`)

Los scripts de base de datos envuelven los comandos Prisma mediante `apps/api/helpers/scripts/migrate.ts`:

1. Validan el comando permitido.
2. Si `DATABASE_URL` ya existe en el entorno del proceso, la usan directamente.
3. En otro caso, cargan desde `apps/api/.env` las credenciales de Infisical, obtienen `DATABASE_URL` y la inyectan temporalmente en `process.env` para ejecutar Prisma.

### Comandos Disponibles

En `apps/api/package.json` existen scripts para estas operaciones. Interactúa con la base de datos mediante estos scripts y no mediante comandos directos de Prisma.

Desde la raíz del repositorio:

- **Generar y aplicar migraciones en desarrollo:**

  ```bash
  pnpm --filter @atlas/api db:migrate
  ```

- **Aplicar migraciones en producción:**

  ```bash
  pnpm --filter @atlas/api db:migrate:deploy
  ```

- **Hacer un push rápido a la BD (solo en desarrollo):**

  ```bash
  pnpm --filter @atlas/api db:push
  ```

- **Abrir Prisma Studio:**
  ```bash
  pnpm --filter @atlas/api db:studio
  ```

### Seguridad en los Scripts

El script contenedor implementa una lista blanca de comandos permitidos y prohíbe explícitamente comandos destructivos en entornos de producción (como `db push`). Además, bloquea de forma predeterminada `migrate reset` para evitar pérdidas de datos accidentales.
