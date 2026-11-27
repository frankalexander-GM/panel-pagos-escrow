# Panel de pagos con aprobación (escrow en 3 pasos)

Un contrato donde el dinero no viaja directo del comprador al vendedor: pasa por un **autorizador** que
aprueba el pago. Y un **dashboard** para operarlo: crear órdenes, aprobar, cobrar, rechazar y reembolsar.

El flujo es exactamente el que pediste, en ese orden:

```
1. Comprador paga  ──►  2. Autorizador aprueba  ──►  3. Receptor cobra
   (queda en escrow)      (libera el pago)            (retira el dinero)
```

Si el autorizador rechaza, o si no decide antes del plazo, el comprador recupera su dinero.

## Los tres roles

| Rol | Qué puede hacer | Cómo se define |
| --- | --- | --- |
| **Comprador** | Crear la orden y pagar; reclamar el reembolso si se rechaza o vence | Es quien llama `createOrder` |
| **Autorizador** | Aprobar o rechazar con motivo | Dirección fija en el contrato (el dueño puede rotarla) |
| **Receptor** | Cobrar la orden aprobada | Se indica al crear la orden |

Un mismo wallet puede ser los tres, pero el contrato los trata por separado: nadie puede aprobar su propio
pago salvo que sea el autorizador designado.

## Estados de una orden

```
                    ┌──────────► Paid (cobrada)
                    │
Pending ──approve───┤
   │                └──────────► Rejected (rechazada) ──refund──► Refunded
   │
   └──(vence el plazo)──refund──► Refunded
```

- **Pending**: el dinero está en el contrato y el stock del tiempo corre.
- **Approved**: el receptor ya puede cobrar, el importe sigue en el contrato.
- **Paid**: el receptor retiró el dinero.
- **Rejected**: el autorizador dijo no, con motivo guardado.
- **Refunded**: el comprador recuperó su pago.

## El contrato

`contracts/PaymentFlow.sol` (Solidity 0.8.24). Cobra en **ETH nativo** o en un **ERC20** según la dirección
de token del constructor (`0x0` = ETH).

| Función | Quién | Qué hace |
| --- | --- | --- |
| `createOrder(receptor, importe, concepto)` | comprador | Deposita y crea la orden |
| `approve(id)` | autorizador | Libera el pago para el receptor |
| `reject(id, motivo)` | autorizador | Rechaza y habilita el reembolso |
| `claim(id)` | receptor | Retira el importe aprobado |
| `refund(id)` | comprador | Recupera el dinero (rechazada o vencida) |
| `setAuthorizer(dirección)` | dueño | Rota el autorizador |
| `setApprovalWindow(segundos)` | dueño | Plazo de aprobación (1 h a 30 días) |
| `setPaused(bool)` | dueño | Frena órdenes nuevas; no bloquea cobros ni reembolsos |

Detalles de diseño:

- **Pago por pull**: el contrato nunca empuja dinero a quien no lo pidió; el receptor ejecuta `claim`.
- **Reentrancy guard** y transferencias seguras (soporta tokens que no devuelven `bool`).
- **Totales agregados** en storage (`totalEscrowed`, `totalApproved`, `totalPaid`, `totalRefunded`) para que
  el dashboard no tenga que recorrer todo el historial.
- **`orderInfo(id)`** devuelve orden + concepto + motivo en una sola llamada.
- Los importes son `uint96` (hasta ~7,9e28 wei), suficiente para cualquier pago real.
- La pausa **nunca** bloquea `claim` ni `refund`: el dinero siempre tiene salida.

## El dashboard

`web/index.html`, sin build. Tiene tres vistas:

- **Resumen**: importes en escrow, por cobrar, pagados y devueltos; el flujo de tres pasos con cuántas
  órdenes hay en cada etapa; actividad reciente.
- **Órdenes**: filtros por estado y tabla con acciones según tu rol (aprobar, rechazar, cobrar, reembolsar).
  Al abrir una orden se ve la línea de tiempo de los tres pasos.
- **Ajustes**: contrato conectado, autorizador, ventana de aprobación y pausa.

Arranca en **modo demo** con siete órdenes de ejemplo y tres wallets simuladas, para que puedas probar los
tres roles sin wallet ni cadena. Al conectar MetaMask pasa a modo real: el dashboard lee el contrato y cada
acción es una transacción firmada.

## Arranque rápido

**Solo mirar el dashboard:** abre `web/index.html`. Ya hay datos de demo; pulsa *Aprobar*, *Cobrar* o
*Reembolso* para ver el flujo completo.

**Con cadena local:**

```powershell
npm install
npm test                  # 17 tests
npm run node              # terminal 1
npm run deploy:local      # terminal 2
```

El deploy imprime la dirección del contrato. Abre la URL que sugiere:

```
web/index.html?contract=0x...
```

Añade la red Hardhat a MetaMask (`http://127.0.0.1:8545`, chain id `31337`), importa una cuenta de prueba y
pulsa **Conectar wallet**. Con la cuenta #0 eres dueño y autorizador; con la #1, comprador o receptor.

Para probar el modo ERC20:

```powershell
$env:PAYMENT="token"; npm run deploy:local
```

## Tests

```powershell
npm test
```

Cubren los tres roles y todos los caminos: importe exacto, aprobación solo por el autorizador y antes del
plazo, cobro solo por el receptor, doble cobro, rechazo con motivo, reembolso por vencimiento, reembolso
indebido, pausa, rotación de autorizador, límites de la ventana, propiedad en dos pasos y la ruta completa
en token ERC20.

## Pasar a producción

1. Añade tu red a `hardhat.config.js` con `url` y `accounts: [process.env.DEPLOYER_KEY]`.
2. Despliega con `npx hardhat run scripts/deploy.js --network <red>`.
3. Designa como autorizador una wallet operativa (idealmente una multisig si el importe lo justifica).
4. Verifica el contrato en el explorador y apunta la dirección.

Lo que este proyecto **no** incluye: comisiones, KYC, cancelación unilateral del comprador antes del plazo,
múltiples autorizadores o firma off-chain. Son extensiones naturales si el negocio las pide.

## Estructura

```
contracts/   PaymentFlow.sol, MockUSD.sol, IERC20.sol
web/         index.html (dashboard completo, demo + wallet)
scripts/     deploy.js
test/        PaymentFlow.test.js (17 tests)
ci/          workflow de GitHub Actions listo para activar
```
