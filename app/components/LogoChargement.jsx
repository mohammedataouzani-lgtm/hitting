// LogoChargement.jsx
// Écran de chargement Hitting : les 4 cubes du logo s'animent en boucle.
// Trois variantes : 'sautille' (jeu de jambes), 'assemblage', 'garde'.
// Uniquement React Native (Animated + Image) : aucune dépendance à installer,
// donc aucun changement de l'empreinte native (runtimeVersion).
//
// Les 4 images sont dans assets/loader/ à la racine du projet.
//
// Utilisation :
//   <LogoChargement texte="Chargement du ring" />
//   <LogoChargement texte="Chargement du ring" styleTexte={{ color: '#ffffff' }} />  (sur fond sombre)
//   <LogoChargement taille={140} variante="sautille" />

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, StyleSheet, Text, View } from 'react-native';

const IMAGES = {
  tl: require('../../assets/loader/cube-blanc-haut.png'),
  tr: require('../../assets/loader/cube-bleu.png'),
  br: require('../../assets/loader/cube-blanc-bas.png'),
  bl: require('../../assets/loader/cube-rouge.png'),
};

// Position de chaque cube dans le logo, en fraction de la largeur du logo.
// Ordre = ordre de dessin du logo d'origine (le cube rouge passe devant le blanc du haut).
const DISPOSITION = {
  ratio: 0.9182, // hauteur / largeur du logo
  cubes: [
    { id: 'tl', x: 0, y: 0, l: 0.4871, h: 0.5626 }, // blanc, en haut à gauche
    { id: 'tr', x: 0.5033, y: 0.0007, l: 0.4925, h: 0.5657 }, // bleu, en haut à droite
    { id: 'br', x: 0.5347, y: 0.3709, l: 0.4653, h: 0.5474 }, // blanc, en bas à droite
    { id: 'bl', x: 0.0295, y: 0.3584, l: 0.4684, h: 0.549 }, // rouge, en bas à gauche
  ],
};

// Retire les points en double (même instant) en gardant le dernier.
function nettoyer(piste) {
  const resultat = [];
  piste.forEach(([t, v]) => {
    if (resultat.length && resultat[resultat.length - 1][0] === t) resultat[resultat.length - 1] = [t, v];
    else resultat.push([t, v]);
  });
  return resultat;
}

// Images clés de chaque cube : listes de [instant en ms, valeur].
// Les déplacements (tx, ty) sont en fraction de la largeur du logo.
function construirePistes(variante, cube) {
  const fixe = (duree, v) => [
    [0, v],
    [duree, v],
  ];

  if (variante === 'assemblage') {
    // Les cubes tombent un par un, le logo se forme, puis s'efface et recommence.
    const duree = 2600;
    const rang = { tl: 0, tr: 1, bl: 2, br: 3 }[cube.id];
    const s = rang * 140;
    const e = 1900 + rang * 40;
    return {
      duree,
      marge: { x: 0, y: 0.36 },
      tx: fixe(duree, 0),
      ty: nettoyer([
        [0, -0.35],
        [s, -0.35],
        [s + 95, -0.2],
        [s + 190, -0.09],
        [s + 285, -0.025],
        [s + 380, 0],
        [s + 470, -0.022],
        [s + 560, 0],
        [e, 0],
        [e + 250, 0.03],
        [duree, 0.03],
      ]),
      sx: nettoyer([
        [0, 1],
        [e, 1],
        [e + 250, 0.9],
        [duree, 0.9],
      ]),
      sy: nettoyer([
        [0, 1],
        [e, 1],
        [e + 250, 0.9],
        [duree, 0.9],
      ]),
      op: nettoyer([
        [0, 0],
        [s, 0],
        [s + 95, 0.7],
        [s + 190, 1],
        [e, 1],
        [e + 250, 0],
        [duree, 0],
      ]),
    };
  }

  if (variante === 'garde') {
    // Les cubes s'écartent du centre puis se resserrent, comme une respiration.
    const duree = 1600;
    const d = 0.045;
    const cx = cube.x + cube.l / 2 - 0.5;
    const cy = cube.y + cube.h / 2 - DISPOSITION.ratio / 2;
    const n = Math.hypot(cx, cy) || 1;
    const f = [0, 0.146, 0.5, 0.854, 1, 0.854, 0.5, 0.146, 0];
    return {
      duree,
      marge: { x: 0.06, y: 0.06 },
      tx: f.map((k, i) => [i * 200, (k * d * cx) / n]),
      ty: f.map((k, i) => [i * 200, (k * d * cy) / n]),
      sx: fixe(duree, 1),
      sy: fixe(duree, 1),
      op: fixe(duree, 1),
    };
  }

  // 'sautille' (par défaut) : jeu de jambes, chaque cube saute à son tour dans le sens des aiguilles d'une montre.
  const duree = 1500;
  const s = { tl: 0, tr: 1, br: 2, bl: 3 }[cube.id] * 180;
  const D = 360; // durée d'un saut
  const h = 0.11; // hauteur du saut
  const ecrase = 0.92; // écrasement à la réception
  const compense = ((1 - ecrase) * cube.h) / 2; // garde la base du cube au sol pendant l'écrasement
  const forme = [0, -0.51, -0.84, -1, -0.84, -0.51, 0];
  const instants = [0, 0.15, 0.3, 0.5, 0.7, 0.85, 1];
  return {
    duree,
    marge: { x: 0, y: 0.12 },
    tx: fixe(duree, 0),
    ty: nettoyer([
      [0, 0],
      ...instants.map((k, i) => [s + k * D, forme[i] * h]),
      [s + D + 70, compense],
      [s + D + 170, 0],
      [duree, 0],
    ]),
    sx: nettoyer([
      [0, 1],
      [s + D, 1],
      [s + D + 70, 1.05],
      [s + D + 170, 1],
      [duree, 1],
    ]),
    sy: nettoyer([
      [0, 1],
      [s + D, 1],
      [s + D + 70, ecrase],
      [s + D + 170, 1],
      [duree, 1],
    ]),
    op: fixe(duree, 1),
  };
}

export default function LogoChargement({ taille = 120, variante = 'assemblage', texte, styleTexte, style }) {
  const progression = useRef(new Animated.Value(0)).current;
  const [mouvementReduit, setMouvementReduit] = useState(false);
  const { duree, marge } = construirePistes(variante, DISPOSITION.cubes[0]);

  // Respecte le réglage « Réduire les animations » du téléphone : le logo reste alors immobile
  useEffect(() => {
    let actif = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((valeur) => {
        if (actif) setMouvementReduit(valeur);
      })
      .catch(() => {});
    const abonnement = AccessibilityInfo.addEventListener('reduceMotionChanged', setMouvementReduit);
    return () => {
      actif = false;
      abonnement?.remove?.();
    };
  }, []);

  useEffect(() => {
    if (mouvementReduit) return undefined;
    progression.setValue(0);
    const boucle = Animated.loop(
      Animated.timing(progression, {
        toValue: 1,
        duration: duree,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    boucle.start();
    return () => boucle.stop();
  }, [mouvementReduit, duree, progression]);

  const stylesAnimes = useMemo(
    () =>
      DISPOSITION.cubes.map((cube) => {
        const p = construirePistes(variante, cube);
        const interpoler = (piste, echelle = 1) =>
          progression.interpolate({
            inputRange: piste.map(([t]) => t / p.duree),
            outputRange: piste.map(([, v]) => v * echelle),
            extrapolate: 'clamp',
          });
        return {
          opacity: interpoler(p.op),
          transform: [
            { translateX: interpoler(p.tx, taille) },
            { translateY: interpoler(p.ty, taille) },
            { scaleX: interpoler(p.sx) },
            { scaleY: interpoler(p.sy) },
          ],
        };
      }),
    [variante, taille, progression],
  );

  // Marge autour du logo pour que les cubes ne soient pas coupés quand ils bougent.
  // Elle est compensée par des marges négatives : dans la mise en page, le bloc
  // n'occupe que la place du logo (et du texte), il reste donc bien centré.
  const mx = marge.x * taille;
  const my = marge.y * taille;

  return (
    <View
      style={[{ alignItems: 'center', marginTop: -my, marginBottom: texte ? 0 : -my }, style]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={texte || 'Chargement en cours'}
    >
      <View
        style={{ width: taille + 2 * mx, height: taille * DISPOSITION.ratio + 2 * my, marginHorizontal: -mx }}
      >
        {DISPOSITION.cubes.map((cube, i) => (
          <Animated.Image
            key={cube.id}
            source={IMAGES[cube.id]}
            resizeMode="contain"
            style={[
              {
                position: 'absolute',
                left: mx + cube.x * taille,
                top: my + cube.y * taille,
                width: cube.l * taille,
                height: cube.h * taille,
              },
              mouvementReduit ? null : stylesAnimes[i],
            ]}
          />
        ))}
      </View>

      {texte ? (
        <Text style={[styles.texte, { marginTop: ECART_TEXTE - my }, styleTexte]}>{texte}</Text>
      ) : null}
    </View>
  );
}

const ECART_TEXTE = 22; // espace entre le bas du logo et le texte

const styles = StyleSheet.create({
  texte: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.5,
    color: '#8D1C19', // rouge du logo
    textAlign: 'center',
  },
});
