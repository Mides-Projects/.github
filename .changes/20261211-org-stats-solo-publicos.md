---
tipo: fix
---
El workflow de estadísticas falla si el token de una organización no ve ningún repo privado, en vez de publicar una tarjeta con solo los públicos.

Qué probar: correr Org stats con un token pendiente de aprobación y ver que falla con «sees no private repository».
