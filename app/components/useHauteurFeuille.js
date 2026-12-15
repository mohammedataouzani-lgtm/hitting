// Hauteur d'une feuille du bas, limitée pour qu'elle commence toujours sous
// la zone sûre (barre d'état, encoche, Dynamic Island), avec une marge : sinon
// la croix de fermeture peut se retrouver sous l'heure et la batterie, hors
// d'atteinte. Utilisable dans une Modal : le contexte de SafeAreaProvider
// (App.js) y est transmis.
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

export const MARGE_SOUS_ZONE_SURE = 16;

// fraction : part de la hauteur de l'écran voulue (0.85 = 85 %).
export default function useHauteurFeuille(fraction = 1) {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  return Math.round(Math.min(height * fraction, height - insets.top - MARGE_SOUS_ZONE_SURE));
}
