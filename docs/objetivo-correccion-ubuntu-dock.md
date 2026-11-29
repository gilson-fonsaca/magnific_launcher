# Corrección de Magnific Launcher para Ubuntu Dock

## Objetivo

Conservar Ubuntu Dock como lanzador principal y conseguir una ampliación de iconos progresiva, fluida y estable al mover el puntero. El cambio debe funcionar con GNOME Shell 50.1 en Wayland, Ubuntu Dock 105 y Compiz alike magic lamp effect 25, sin tocar archivos/configuración de esas extensiones ni cambiar la geometría de minimización que Magic Lamp usa.

Valores iniciales requeridos: escala máxima 1.30, radio de influencia progresivo para los iconos vecinos, transición de 150 ms y restauración de 150 ms. La animación debe basarse en posiciones y medidas de layout estables, usar escalado Clutter solo sobre el gráfico del icono y mantener el botón/contenedor del Dock intactos.

## Criterios de aceptación

- Al pasar de icono a icono, el tamaño cambia de forma continua y no tiembla con el puntero quieto.
- El máximo nunca supera el factor configurado (por defecto 1.30).
- Pasar por separadores u otros elementos sin gráfico de aplicación no amplía el Dock.
- La geometría asignada por Ubuntu Dock no cambia; la ampliación crece desde abajo y no escala el contenedor general.
- Aplicaciones favoritas/en ejecución, ventanas abiertas/cerradas, cambios de espacio y reconstrucción del Dock siguen disponibles.
- Magic Lamp y la ocultación inteligente conservan su comportamiento.
- No se dejan animaciones, conexiones o escalas residuales al desactivar Magnific Launcher.
- No se declaran resueltos los síntomas visuales hasta que el usuario confirme la interacción real en su escritorio.

## Diagnóstico del código de origen

La copia instalada y la fuente coincidían byte por byte al iniciar el trabajo. El recorrido del código encontró los siguientes mecanismos que explican los síntomas:

1. `get_width()` se leía del actor escalado para derivar el factor; las iteraciones podían usar dimensiones afectadas por la transformación previa.
2. El puntero se convertía a coordenadas locales de cada actor ya transformado. La selección producía un índice único y el efecto cambiaba por anillos discretos, en vez de seguir continuamente la distancia al puntero.
3. El caché aceptaba todos los hijos visibles con ancho positivo. El usuario confirmó que el agrandado anómalo ocurría al cruzar el separador; ese elemento podía entrar en el cálculo con un ancho pequeño/transitorio.
4. Se escalaba el actor completo del botón. Esto cambia la superficie visual y la detección asociada al botón, y puede interferir con transformaciones externas que usan dicho actor.
5. `remove_all_transitions()` durante la restauración/desactivación podía cancelar transiciones de terceros sobre el mismo actor.

La concurrencia de `ease()` con eventos frecuentes de movimiento podía sustituir repetidamente el destino y contribuir a una sensación de retraso o saltos. La detección anterior también dependía de cambios de índice, por lo que no seguía el movimiento dentro de un icono.

## Cambios aplicados

- La distancia se calcula en el espacio del contenedor de iconos, contra el centro y tamaño asignados por layout de cada botón, sin leer dimensiones visuales transformadas para ese cálculo.
- El caché exige un actor gráfico conocido (`icon`, `_icon` o `_iconContainer`) con dimensiones finitas y plausibles. No escala botones, separadores ni el contenedor general.
- El factor cambia con una curva continua suave y queda acotado por configuración y por un límite absoluto. Los destinos cercanos al objetivo actual se ignoran para limitar reinicios superfluos.
- La escala pivota en el centro inferior del gráfico. La restauración usa una transición Clutter, no una espera periódica.
- Se cancelan únicamente transiciones de escala propias al desmontar, se restauran escala y pivote originales, y se desconectan señales y el idle de reconstrucción.
- Se vuelve a descubrir el Dock tras cambios de extensiones, monitores, ocultar Overview o destrucción del actor.
- Preferencias nuevas: escala máxima, alcance de vecinos, duración de seguimiento, duración de restauración, curva y logs. El modo diagnóstico registra cantidad de gráficos detectados.

## Validación y estado visual

Validaciones realizadas:

- `node --input-type=module --check` sobre `extension.js`, `prefs.js` y `magnification.js`: pasó.
- `glib-compile-schemas --strict --dry-run schemas`: pasó.
- `git diff --check`: pasó.
- `node --test tests/magnification.test.mjs`: 3 pruebas pasaron (centro/radio, continuidad y monotonicidad, límites/entradas inválidas).
- Copia instalada actualizada y hashes de los archivos fuente cotejados. Se intentó recargar únicamente Magnific Launcher; no se reinició GNOME Shell.
- Tras el reporte del usuario de que no había efecto, el journal mostró que el proceso todavía ejecuta el módulo previo (rutas de stack en líneas 300–381, ausentes del archivo nuevo) y falla al consultar las claves antiguas `zoom-pixels` y `restore-delay`, retiradas del esquema nuevo.
- La inspección posterior encontró que la ruta instalada había vuelto a contener la copia original y no tenía `magnification.js`; se sincronizaron de nuevo todos los archivos y se cotejaron los hashes fuente/instalación.
- En el siguiente inicio de sesión, la carpeta de la extensión volvió a desaparecer. El journal registró la descarga del paquete oficial antiguo a `extension-updates/`; se aumenta la versión del manifiesto local a 2 para que un paquete remoto versión 1 no sustituya esta revisión.
- Se reinstaló versión 2 y se verificaron sus hashes, pero `gnome-extensions` indicó que el UUID no existe en el gestor de la sesión actual (la descubrió antes de reinstalar). Se pidió otra salida/inicio de sesión ya autorizada para que el gestor detecte la carpeta instalada.
- El journal de diagnóstico confirmó conexión con actores del Dock pero `cached 0 graphic icons`. Ubuntu Dock 105 envuelve cada `AppIcon` en `DashItemContainer.child`; el selector anterior examinaba el contenedor. Se corrigió para seguir ese hijo y se añadió una descripción acotada de los primeros hijos si sigue vacío.
- Tras cargar esa corrección, el journal pasó a mostrar 8–9 gráficos detectados. Para investigar el reporte de que aún no se percibe movimiento, se añadió telemetría limitada (dos mensajes por segundo como máximo) de eventos de puntero y escala objetivo, condicionada a `debug-logging`.
- En Wayland, desactivar/activar no sustituyó el módulo ES ya importado por esa sesión. La fuente instalada es la nueva, pero GNOME Shell necesita una sesión nueva para cargarla efectivamente.

- Tras iniciar sesión con la telemetría, el journal no registró ningún evento de puntero aunque el usuario pasó el ratón por el Dock: en GNOME Shell 50 la señal `motion-event` de `dashtodockBox` no llega a la extensión. Se reemplazó por la propiedad `hover` del mismo actor (mantenida por St y usada por la ocultación automática del Dock): con `notify::hover` se inicia un seguimiento por frame (~16 ms) con `global.get_pointer()`, que solo recalcula si el puntero se movió y se detiene al salir, restaurando la escala.
- `_alive()` no detectaba actores destruidos (GJS no lanza excepción, solo registra "has been already disposed"). Ahora se registra la señal `destroy` de cada actor usado y se desconecta al soltarlo o desactivar.
- Inspección en vivo (modo inseguro activado temporalmente por el usuario y desactivado al terminar): los controladores están conectados a los dos `dashtodockBox` reales (multi-monitor) y `hover` pasa a `true` al recorrer los iconos.
- Validación visual: el usuario confirmó el 2026-11-29 que los iconos se agrandan. El journal mostró escalas objetivo de 1.005 a 1.246 según la distancia al centro, sin superar 1.30, y sin avisos de actores liberados.

Pendiente: verificar en el escritorio que Magic Lamp y la ocultación inteligente conservan su comportamiento, y desactivar `debug-logging` para uso normal.

## Instalación y rollback

Se guardó una copia completa en `/tmp/magnific-launcher-backup-20261128-230600`. Para rollback, deshabilitar solo Magnific Launcher, restaurar esa copia completa en `~/.local/share/gnome-shell/extensions/magnific-launcher@gilsonf/`, recompilar `schemas/gschemas.compiled` con `glib-compile-schemas` y volver a habilitar Magnific Launcher. No hace falta tocar Ubuntu Dock, Magic Lamp, GSettings de Ubuntu Dock ni su CSS. Si el cambio no carga en Wayland tras desactivar/activar, no reiniciar GNOME Shell sin autorización.

## Registro

- Rama: `fix/smooth-dock-magnification`.
- Base: copia instalada idéntica a la fuente al comenzar.
- Estado operativo: seguimiento por `hover` instalado y confirmado visualmente por el usuario; queda pendiente la verificación de Magic Lamp e intellihide.
