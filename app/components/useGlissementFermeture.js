import { useRef } from 'react';
import { PanResponder } from 'react-native';

// ─────────────────────────────────────────────
// GLISSER LA POIGNÉE VERS LE BAS POUR FERMER UNE FEUILLE
// À attacher (panHandlers) à la seule poignée de la feuille, une zone d'au
// moins 44 pt de haut : les éléments de liste et les boutons de la feuille
// reçoivent toujours les touchers. Quand le PanResponder couvrait toute la
// feuille, il prenait un simple toucher pour un balayage et, sur iPhone, la
// feuille se fermait.
// ─────────────────────────────────────────────
export default function useGlissementFermeture(translateY, close, open) {
  // Toujours les dernières versions de close / open (le PanResponder est créé une fois)
  const actions = useRef({ close, open });
  actions.current = { close, open };
  return useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      // Seulement un mouvement vertical vers le bas
      onMoveShouldSetPanResponder: (_, g) => g.dy > 10 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderMove: (_, g) => { if (g.dy > 0) translateY.setValue(g.dy); },
      onPanResponderRelease: (_, g) => {
        if (g.dy > 120 || (g.vy > 0.5 && g.dy > 40)) actions.current.close();
        else actions.current.open();
      },
      // Geste interrompu par le système : la feuille revient en place
      onPanResponderTerminate: () => actions.current.open(),
    })
  ).current;
}
