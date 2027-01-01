import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import {
    createVRMAnimationClip,
    VRMAnimationLoaderPlugin,
    VRMLookAtQuaternionProxy,
} from "@pixiv/three-vrm-animation";

type WeightedAnimationEntry = {
    key: string;
    url: string;
    weight: number;
    clip?: THREE.AnimationClip;
    action?: THREE.AnimationAction;
};

class WeightedAnimationPoolController {
    private mixer: THREE.AnimationMixer;
    private vrm: any;
    private pools = new Map<string, WeightedAnimationEntry[]>();
    private activeState: string | null = null;
    private activeEntry: WeightedAnimationEntry | null = null;
    private lastRollAt = 0;
    private readonly minRollMs = 1500;

    constructor(mixer: THREE.AnimationMixer, vrm: any) {
        this.mixer = mixer;
        this.vrm = vrm;
    }

    hasState(stateName: string): boolean {
        return this.pools.has(stateName);
    }

    registerState(stateName: string, entries: Array<{ key: string; url: string; weight: number }>) {
        this.pools.set(
            stateName,
            entries.map((entry) => ({ ...entry, clip: undefined, action: undefined })),
        );
    }

    async loadState(stateName: string, loader: GLTFLoader) {
        const pool = this.pools.get(stateName);
        if (!pool) return;

        for (const entry of pool) {
            try {
                const gltf = await loader.loadAsync(entry.url);
                const vrmAnimation = gltf.userData.vrmAnimations?.[0];
                if (!vrmAnimation) {
                    console.warn(`VRMA mancante in ${entry.url}`);
                    continue;
                }

                const rawClip = createVRMAnimationClip(vrmAnimation, this.vrm);
                const clip = this.makeLoopClip(rawClip);
                if (!clip || clip.tracks.length === 0) {
                    console.warn(`VRMA ${entry.url} has no playable tracks.`);
                    continue;
                }

                const action = this.mixer.clipAction(clip);
                action.enabled = true;
                action.loop = THREE.LoopRepeat;
                action.clampWhenFinished = false;
                action.zeroSlopeAtStart = true;
                action.zeroSlopeAtEnd = true;
                action.setEffectiveWeight(0);
                action.paused = false;

                entry.clip = clip;
                entry.action = action;
            } catch (error) {
                console.warn(`Impossibile caricare ${stateName}/${entry.key}:`, error);
            }
        }
    }

    private sanitizeClipForInPlaceMotion(clip: THREE.AnimationClip): THREE.AnimationClip {
        if (!this.vrm?.humanoid) {
            return clip;
        }

        const hipsNode = this.vrm.humanoid.getNormalizedBoneNode("hips");
        const blockedTrackNames = new Set<string>([
            "hips.position",
            "hipsParent.position",
            "Armature.position",
            "Root.position",
        ]);

        if (hipsNode?.name) {
            blockedTrackNames.add(`${hipsNode.name}.position`);
        }

        const filteredTracks = clip.tracks.filter((track) => {
            if (blockedTrackNames.has(track.name)) {
                return false;
            }

            if (track.name.toLowerCase().endsWith(".position")) {
                const lower = track.name.toLowerCase();
                if (
                    lower.includes("hip") ||
                    lower.includes("root") ||
                    lower.includes("armature") ||
                    lower.includes("hipsparent")
                ) {
                    return false;
                }
            }

            return true;
        });

        if (filteredTracks.length === clip.tracks.length) {
            return clip;
        }

        if (filteredTracks.length === 0) {
            return clip;
        }

        return new THREE.AnimationClip(`${clip.name}_inPlace`, clip.duration, filteredTracks);
    }

    private makeLoopClip(clip: THREE.AnimationClip): THREE.AnimationClip {
        const inPlaceClip = this.sanitizeClipForInPlaceMotion(clip);
        const loops = inPlaceClip.tracks.map((track) => {
            const cloned = track.clone();
            const valueSize = typeof cloned.getValueSize === "function" ? cloned.getValueSize() : 0;

            if (!valueSize || !cloned.values || cloned.values.length < valueSize * 2) {
                return cloned;
            }

            const values = cloned.values;
            const lastOffset = values.length - valueSize;
            for (let i = 0; i < valueSize; i += 1) {
                values[lastOffset + i] = values[i];
            }

            return cloned;
        });

        return new THREE.AnimationClip(`${inPlaceClip.name}_loop`, inPlaceClip.duration, loops);
    }

    private chooseWeightedEntry(stateName: string, excludeKey?: string): WeightedAnimationEntry | null {
        const pool = this.pools.get(stateName);
        if (!pool || pool.length === 0) return null;

        const candidates = excludeKey ? pool.filter((entry) => entry.key !== excludeKey) : pool;
        if (candidates.length === 0) return pool[0] ?? null;

        const total = candidates.reduce((sum, entry) => sum + (entry.weight || 0), 0);
        if (total <= 0) return candidates[0] ?? null;

        let roll = Math.random() * total;
        for (const entry of candidates) {
            roll -= entry.weight || 0;
            if (roll <= 0) return entry;
        }

        return candidates[0] ?? null;
    }

    setState(stateName: string): WeightedAnimationEntry | null {
        const pool = this.pools.get(stateName);
        if (!pool || pool.length === 0) return null;

        const now = performance.now();
        if (this.activeState === stateName && this.activeEntry && now - this.lastRollAt < this.minRollMs) {
            return this.activeEntry;
        }

        const nextEntry = this.chooseWeightedEntry(
            stateName,
            this.activeState === stateName ? this.activeEntry?.key : undefined,
        );
        if (!nextEntry || !nextEntry.action) return null;

        if (this.activeEntry && this.activeEntry.action && this.activeEntry.action !== nextEntry.action) {
            this.activeEntry.action.fadeOut(0.25);
        }

        nextEntry.action.reset();
        nextEntry.action.fadeIn(0.25);
        nextEntry.action.setLoop(THREE.LoopRepeat, Infinity);
        nextEntry.action.setEffectiveWeight(1);
        nextEntry.action.paused = false;

        if (!nextEntry.action.isRunning()) {
            nextEntry.action.play();
        }

        this.activeState = stateName;
        this.activeEntry = nextEntry;
        this.lastRollAt = now;
        return nextEntry;
    }

    getActiveEntry(): WeightedAnimationEntry | null {
        return this.activeEntry;
    }

    update(_deltaTime: number) {
        if (!this.activeState || !this.activeEntry || !this.activeEntry.action) return;

        const clip = this.activeEntry.action.getClip();
        if (!clip) return;

        const remaining = Math.max(0, clip.duration - this.activeEntry.action.time);
        const nearEnd = remaining <= Math.min(0.3, Math.max(0.12, clip.duration * 0.15));
        const now = performance.now();

        if (nearEnd && now - this.lastRollAt > this.minRollMs) {
            const nextEntry = this.chooseWeightedEntry(this.activeState, this.activeEntry.key);
            if (nextEntry && nextEntry.action && nextEntry.action !== this.activeEntry.action) {
                this.setState(this.activeState);
            }
        }
    }
}

class Avatar {
    currentVrm: any = undefined;
    canvas: HTMLCanvasElement;
    renderer: THREE.WebGLRenderer;
    camera: THREE.PerspectiveCamera;
    scene: THREE.Scene
    controls: OrbitControls;
    clock: THREE.Clock;
    idleTime: number;
    isInitialPoseSet: boolean;
    // ========== ANIMATION STATE ==========
    currentAnimationState: string = "idle"; // idle, listening, speaking, thinking, grabbing
    previousAnimationState: string = "idle";
    animationTransitionTime: number = 0;
    animationTransitionDuration: number = 0.3; // 300ms di transizione smooth
    handObject: THREE.Object3D = null;
    handAnchor: THREE.Group = null;
    customTexture: THREE.Texture = null;
    animationMixer: THREE.AnimationMixer | null = null;
    animationActions: Map<string, THREE.AnimationAction> = new Map();
    activeAnimationAction: THREE.AnimationAction | null = null;
    activeOfficialState: string | null = null;
    weightedAnimationPool: WeightedAnimationPoolController | null = null;
    useOfficialAnimationPlayer: boolean = false;
    keepCharacterAnchored: boolean = true;
    loopBlendWindowSec: number = 0.90;
    officialStateMap: Record<string, string | null> = {
        idle: "idle",
        thinking: "thinking",
        listening: "idle",
        speaking: "talking",
        grabbing: "thinking",
    };

    constructor(avatar_canvas: string, VRM_MODEL_PATH: string, loadingDiv: HTMLElement) {

        this.canvas = document.getElementById(avatar_canvas) as HTMLCanvasElement;
        this.renderer = new THREE.WebGLRenderer({
            canvas: this.canvas,
            antialias: true,
            alpha: true,
        });
        this.renderer.setSize(this.canvas.clientWidth, this.canvas.clientHeight);
        this.renderer.setPixelRatio(window.devicePixelRatio);

        this.camera = new THREE.PerspectiveCamera(
            30.0,
            this.canvas.clientWidth / this.canvas.clientHeight,
            0.1,
            20.0,
        );
        this.camera.position.set(0.0, 0.35, 1.7);


        this.scene = new THREE.Scene();

        const light = new THREE.DirectionalLight(0xffffff, Math.PI);
        light.position.set(1.0, 1.0, 1.0).normalize();
        this.scene.add(light);


        // ========== VRM LOADING ==========
        const loader = new GLTFLoader();
        loader.crossOrigin = "anonymous";
        loader.register((parser) => new VRMLoaderPlugin(parser));

        loader.load(
            VRM_MODEL_PATH,
            (gltf) => {
                const vrm = gltf.userData.vrm;
                VRMUtils.removeUnnecessaryVertices(gltf.scene);
                VRMUtils.combineSkeletons(gltf.scene);
                VRMUtils.combineMorphs(vrm);

                vrm.scene.traverse((obj) => {
                    obj.frustumCulled = false;
                });

                this.currentVrm = vrm;

                // Required if a VRMA clip contains lookAt tracks.
                if (vrm.lookAt) {
                    const lookAtQuatProxy = new VRMLookAtQuaternionProxy(vrm.lookAt);
                    vrm.scene.add(lookAtQuatProxy);
                }

                this.scene.add(vrm.scene);
                loadingDiv.classList.add("hidden");
                console.log("VRM caricato!", vrm);
                void this.initializeOfficialAnimations();
            },
            (progress) => {
                const percent = (100.0 * (progress.loaded / progress.total)).toFixed(
                    1,
                );
                loadingDiv.innerHTML = `<div>${percent}%</div><div class="spinner"></div>`;
            },
            (error) => {
                console.error("Errore caricamento VRM:", error);
                loadingDiv.innerHTML = `<div style="color: red;">Errore: ${error.message}</div>`;
            },
        );

        // ========== ANIMATION LOOP ==========
        this.clock = new THREE.Clock();
        this.clock.start();

        // Idle animation state
        this.idleTime = 0;
        this.isInitialPoseSet = false;


    }

    setAnimationState(newState) {
        if (this.currentAnimationState !== newState) {
            this.previousAnimationState = this.currentAnimationState;
            this.currentAnimationState = newState;
            this.animationTransitionTime = 0; // Resetta il timer di transizione

            if (this.useOfficialAnimationPlayer) {
                this.playOfficialAnimationState(newState);
            }
        }
    }

    resolveOfficialAnimationState(state: string): string {
        return this.officialStateMap[state] ?? "idle";
    }

    sanitizeClipForInPlaceMotion(clip: THREE.AnimationClip): THREE.AnimationClip {
        if (!this.keepCharacterAnchored || !this.currentVrm?.humanoid) {
            return clip;
        }

        const hipsNode = this.currentVrm.humanoid.getNormalizedBoneNode("hips");
        const blockedTrackNames = new Set<string>([
            "hips.position",
            "hipsParent.position",
            "Armature.position",
            "Root.position",
        ]);

        if (hipsNode?.name) {
            blockedTrackNames.add(`${hipsNode.name}.position`);
        }

        const filteredTracks = clip.tracks.filter((track) => {
            if (blockedTrackNames.has(track.name)) {
                return false;
            }

            // Safety net for some exporters that encode root translations with generic names.
            if (track.name.toLowerCase().endsWith(".position")) {
                const lower = track.name.toLowerCase();
                if (
                    lower.includes("hip") ||
                    lower.includes("root") ||
                    lower.includes("armature") ||
                    lower.includes("hipsparent")
                ) {
                    return false;
                }
            }

            return true;
        });

        if (filteredTracks.length === clip.tracks.length) {
            return clip;
        }

        if (filteredTracks.length === 0) {
            console.warn(`VRMA clip ${clip.name} became empty after filtering; using original clip.`);
            return clip;
        }

        return new THREE.AnimationClip(`${clip.name}_inPlace`, clip.duration, filteredTracks);
    }

    makeClipLoopSeamless(clip: THREE.AnimationClip): THREE.AnimationClip {
        const seamlessTracks = clip.tracks.map((track) => {
            const clonedTrack = track.clone();
            const valueSize = typeof clonedTrack.getValueSize === "function" ? clonedTrack.getValueSize() : 0;

            if (!valueSize || !clonedTrack.values || clonedTrack.values.length < valueSize * 2) {
                return clonedTrack;
            }

            const values = clonedTrack.values;
            const firstOffset = 0;
            const lastOffset = values.length - valueSize;

            for (let i = 0; i < valueSize; i += 1) {
                values[lastOffset + i] = values[firstOffset + i];
            }

            return clonedTrack;
        });

        return new THREE.AnimationClip(`${clip.name}_seamless`, clip.duration, seamlessTracks);
    }

    addLoopBlendWindow(clip: THREE.AnimationClip, blendWindowSec = 0.18): THREE.AnimationClip {
        const duration = clip.duration;
        // Keep loop blending subtle and proportional: an oversized window can flatten
        // short clips (often perceived as "animation not loading").
        const effectiveWindow = Math.min(blendWindowSec, duration * 0.2);

        if (!duration || duration <= 0 || effectiveWindow <= 0.01) {
            return clip;
        }

        const loopBlendStart = duration - effectiveWindow;

        const blendedTracks = clip.tracks.map((track) => {
            const clonedTrack = track.clone();
            const valueSize = typeof clonedTrack.getValueSize === "function" ? clonedTrack.getValueSize() : 0;

            if (!valueSize || !clonedTrack.times || clonedTrack.times.length < 2) {
                return clonedTrack;
            }

            const interpolant = clonedTrack.createInterpolant(new Float32Array(valueSize));
            const blendStartSample = interpolant.evaluate(loopBlendStart);

            const firstValue: number[] = [];
            for (let i = 0; i < valueSize; i += 1) {
                firstValue.push(clonedTrack.values[i]);
            }

            const keptTimes: number[] = [];
            const keptValues: number[] = [];
            for (let i = 0; i < clonedTrack.times.length; i += 1) {
                const t = clonedTrack.times[i];
                if (t < loopBlendStart) {
                    keptTimes.push(t);
                    const base = i * valueSize;
                    for (let j = 0; j < valueSize; j += 1) {
                        keptValues.push(clonedTrack.values[base + j]);
                    }
                }
            }

            keptTimes.push(loopBlendStart);
            for (let j = 0; j < valueSize; j += 1) {
                keptValues.push(blendStartSample[j]);
            }

            keptTimes.push(duration);
            for (let j = 0; j < valueSize; j += 1) {
                keptValues.push(firstValue[j]);
            }

            clonedTrack.times = new Float32Array(keptTimes);
            clonedTrack.values = new Float32Array(keptValues);
            return clonedTrack;
        });

        return new THREE.AnimationClip(`${clip.name}_loopBlend`, clip.duration, blendedTracks);
    }

    async initializeOfficialAnimations() {
        if (!this.currentVrm) return;

        const loader = new GLTFLoader();
        loader.crossOrigin = "anonymous";
        loader.register((parser) => new VRMAnimationLoaderPlugin(parser));

        const stateToPool: Record<string, Array<{ key: string; url: string; weight: number }>> = {
            idle: [
                { key: "idle_1", url: "/animations/idle_1.vrma", weight: 80 },
                { key: "idle_2", url: "/animations/idle_2.vrma", weight: 20 },
            ],
            talking: [
                { key: "talk_1", url: "/animations/talking.vrma", weight: 100 },
            ],
            thinking: [
                { key: "think_1", url: "/animations/thinking.vrma", weight: 100 },
            ],
        };

        this.animationMixer = new THREE.AnimationMixer(this.currentVrm.scene);
        this.animationActions.clear();
        this.weightedAnimationPool = new WeightedAnimationPoolController(this.animationMixer, this.currentVrm);

        for (const [state, entries] of Object.entries(stateToPool)) {
            this.weightedAnimationPool.registerState(state, entries);
            await this.weightedAnimationPool.loadState(state, loader);
        }

        if (!this.weightedAnimationPool.hasState("idle") && this.animationActions.size === 0) {
            console.warn("Nessun VRMA caricato, uso fallback procedurale.");
            this.useOfficialAnimationPlayer = false;
            return;
        }

        this.useOfficialAnimationPlayer = true;
        this.playOfficialAnimationState(this.currentAnimationState, true);
        console.log("Animation player ufficiale attivo (VRMA con weighted pool).");
    }

    playOfficialAnimationState(state: string, force = false): boolean {
        if (!this.useOfficialAnimationPlayer || !this.animationMixer) return false;

        const resolvedState = this.resolveOfficialAnimationState(state);

        if (this.weightedAnimationPool?.hasState(resolvedState)) {
            const activeEntry = this.weightedAnimationPool.getActiveEntry();
            if (!force && this.activeOfficialState === resolvedState && this.activeAnimationAction && activeEntry?.action === this.activeAnimationAction) {
                return true;
            }

            const nextEntry = this.weightedAnimationPool.setState(resolvedState);
            const targetAction = nextEntry?.action ?? null;

            if (!targetAction) return false;
            if (!force && this.activeOfficialState === resolvedState && this.activeAnimationAction === targetAction) {
                return true;
            }

            this.animationActions.forEach((action, key) => {
                if (key !== resolvedState) {
                    action.fadeOut(this.animationTransitionDuration);
                }
            });

            this.animationActions.set(resolvedState, targetAction);
            targetAction.enabled = true;
            targetAction.setLoop(THREE.LoopRepeat, Infinity);
            targetAction.setEffectiveTimeScale(1);
            targetAction.setEffectiveWeight(1);
            targetAction.paused = false;

            if (this.activeAnimationAction && this.activeAnimationAction !== targetAction) {
                targetAction.crossFadeFrom(this.activeAnimationAction, this.animationTransitionDuration, false);
            } else {
                targetAction.fadeIn(this.animationTransitionDuration);
            }

            this.activeAnimationAction = targetAction;
            this.activeOfficialState = resolvedState;
            console.log(`Animation state -> ${state} (weighted clip: ${activeEntry?.key ?? resolvedState})`);
            return true;
        }

        const targetAction =
            this.animationActions.get(resolvedState) ?? this.animationActions.get("idle");

        if (!targetAction) return false;
        if (!force && this.activeOfficialState === resolvedState) {
            return true;
        }

        this.animationActions.forEach((action, key) => {
            if (key !== resolvedState) {
                action.fadeOut(this.animationTransitionDuration);
            }
        });

        if (force) {
            targetAction.reset();
        }

        targetAction.enabled = true;
        targetAction.setLoop(THREE.LoopRepeat, Infinity);
        targetAction.setEffectiveTimeScale(1);
        targetAction.setEffectiveWeight(1);
        targetAction.paused = false;

        if (!targetAction.isRunning()) {
            targetAction.play();
        }

        if (this.activeAnimationAction && this.activeAnimationAction !== targetAction) {
            targetAction.crossFadeFrom(this.activeAnimationAction, this.animationTransitionDuration, false);
        } else {
            targetAction.fadeIn(this.animationTransitionDuration);
        }

        this.activeAnimationAction = targetAction;
        this.activeOfficialState = resolvedState;
        console.log(`Animation state -> ${state} (clip: ${resolvedState})`);
        return true;
    }

    // ========== ANIMATION FUNCTIONS ==========

    // ========== IDLE ANIMATION ==========
    updateIdleAnimation(humanoid, time) {

        this.removeObjectFromHand();
        // Respirazione naturale
        const breathCycle = Math.sin(time * 0.8) * 0.015;
        const chest = humanoid.getNormalizedBoneNode("chest");
        if (chest) {
            chest.position.y += breathCycle;
            chest.rotation.x = Math.sin(time * 0.8) * 0.01;
        }

        // Movimento testa - guarda in giro lentamente
        const head = humanoid.getNormalizedBoneNode("head");
        if (head) {
            head.rotation.y = Math.sin(time * 0.3) * 0.15;
            head.rotation.x = Math.cos(time * 0.25) * 0.08 - 0.05;
            head.rotation.z = Math.sin(time * 0.2) * 0.03;
        }

        // Spostamento del peso (sway naturale)
        const hips = humanoid.getNormalizedBoneNode("hips");
        if (hips) {
            hips.position.x = Math.sin(time * 0.4) * 0.02;
            hips.rotation.z = Math.sin(time * 0.4) * 0.02;
        }

        const leftUpperArm = humanoid.getNormalizedBoneNode("leftUpperArm");
        const rightUpperArm = humanoid.getNormalizedBoneNode("rightUpperArm");
        if (leftUpperArm) {
            leftUpperArm.rotation.z = -1.3 + Math.sin(time * 1.1) * 0.05;
            leftUpperArm.rotation.x = Math.sin(time * 1.8) * 0.05;
        }
        if (rightUpperArm) {
            rightUpperArm.rotation.z = 1.3 - Math.sin(time * 2 + Math.PI) * 0.05;
            rightUpperArm.rotation.x = Math.sin(time * 1.8 + Math.PI) * 0.05;
        }
        const leftLowerArm = humanoid.getNormalizedBoneNode("leftLowerArm");
        const rightLowerArm = humanoid.getNormalizedBoneNode("rightLowerArm");
        // Avambracci distesi
        if (leftLowerArm) {
            leftLowerArm.rotation.x = 0;
            leftLowerArm.rotation.z = 0 + Math.sin(time * 1.8) * 0;
        }
        if (rightLowerArm) {
            rightLowerArm.rotation.x = 0;
            rightLowerArm.rotation.z = 0 + Math.sin(time * 1.8 + Math.PI) * 0;
        }

        // Micro movimenti braccia
        const leftShoulder = humanoid.getNormalizedBoneNode("leftShoulder");
        const rightShoulder = humanoid.getNormalizedBoneNode("rightShoulder");
        if (leftShoulder) {
            leftShoulder.rotation.z = Math.sin(time * 0.5) * 0.02;
            leftShoulder.rotation.x = Math.sin(time * 0.5) * 0.02;
        }
        if (rightShoulder)
            rightShoulder.rotation.z = Math.sin(time * 0.5 + Math.PI) * 0.02;


    }

    // ========== LISTENING ANIMATION ==========
    updateListeningAnimation(humanoid, time) {
        // Testa leggermente inclinata, postura attenta
        const head = humanoid.getNormalizedBoneNode("head");
        if (head) {
            head.rotation.y = -0.1 + Math.sin(time * 0.5) * 0.05;
            head.rotation.x = -0.15;
            head.rotation.z = Math.sin(time * 0.3) * 0.02;
        }

        // Postura più eretta
        const spine = humanoid.getNormalizedBoneNode("spine");
        if (spine) {
            spine.rotation.x = -0.08 + Math.sin(time * 0.6) * 0.03;
        }

        // Occhi che seguono
        const leftEye = humanoid.getNormalizedBoneNode("leftEye");
        const rightEye = humanoid.getNormalizedBoneNode("rightEye");
        if (leftEye) leftEye.rotation.y = Math.sin(time * 1.2) * 0.2;
        if (rightEye) rightEye.rotation.y = Math.sin(time * 1.2) * 0.2;
    }

    // ========== SPEAKING ANIMATION ==========
    updateSpeakingAnimation(humanoid, time) {
        // Testa più dinamica durante parlato
        const head = humanoid.getNormalizedBoneNode("head");
        if (head) {
            head.rotation.y =
                Math.sin(time * 1.5) * 0.2 + Math.sin(time * 0.7) * 0.1;
            head.rotation.x = Math.sin(time * 1.2) * 0.12;
            head.rotation.z = Math.sin(time * 0.9) * 0.08;
        }

        // Braccia con gesti naturali
        const leftUpperArm = humanoid.getNormalizedBoneNode("leftUpperArm");
        const rightUpperArm = humanoid.getNormalizedBoneNode("rightUpperArm");
        const chest = humanoid.getNormalizedBoneNode("chest");

        if (leftUpperArm) {
            leftUpperArm.rotation.z = -1.3 + Math.sin(time * 2) * 0.12;
            leftUpperArm.rotation.x = Math.sin(time * 1.8) * 0.08;
        }
        if (rightUpperArm) {
            rightUpperArm.rotation.z = 1.3 - Math.sin(time * 2 + Math.PI) * 0.12;
            rightUpperArm.rotation.x = Math.sin(time * 1.8 + Math.PI) * 0.08;
        }

        // Corpo che si muove naturalmente
        if (chest) {
            chest.rotation.z = Math.sin(time * 1.3) * 0.15;
            chest.rotation.x = Math.sin(time * 1.1) * 0.08;
        }

        // Oscillazione delle spalle
        const leftShoulder = humanoid.getNormalizedBoneNode("leftShoulder");
        const rightShoulder = humanoid.getNormalizedBoneNode("rightShoulder");
        if (leftShoulder) leftShoulder.rotation.z = Math.sin(time * 1.5) * 0.08;
        if (rightShoulder)
            rightShoulder.rotation.z = -Math.sin(time * 1.5 + Math.PI) * 0.08;
    }

    // ========== GRABBING ANIMATION ==========
    updateGrabbingAnimation(humanoid, time) {
        // Mani tese in avanti come per afferrare qualcosa
        const head = humanoid.getNormalizedBoneNode("head");
        if (head) {
            head.rotation.x = 0.15; // guarda leggermente in basso
            head.rotation.y = Math.sin(time * 0.6) * 0.05;
            head.rotation.z = 0;
        }

        const leftUpperArm = humanoid.getNormalizedBoneNode("leftUpperArm");
        const rightUpperArm = humanoid.getNormalizedBoneNode("rightUpperArm");
        const leftLowerArm = humanoid.getNormalizedBoneNode("leftLowerArm");
        const rightLowerArm = humanoid.getNormalizedBoneNode("rightLowerArm");



        // Braccia sollevate in avanti
        if (leftUpperArm) {
            leftUpperArm.rotation.z = -1.4 + Math.sin(time * 1.5) * 0.03;
            leftUpperArm.rotation.x = -0.6 + Math.sin(time * 1.2) * 0.04;
        }
        if (rightUpperArm) {
            rightUpperArm.rotation.z = 1.4 - Math.sin(time * 1.5) * 0.03;
            rightUpperArm.rotation.x = -0.6 + Math.sin(time * 1.2 + Math.PI) * 0.04;
        }

        // Avambracci distesi
        if (leftLowerArm) {
            leftLowerArm.rotation.x = -1.15 + Math.sin(time * 1.8) * 0.03;
            leftLowerArm.rotation.z = -1 + Math.sin(time * 1.8) * 0.03;
        }
        if (rightLowerArm) {
            rightLowerArm.rotation.x = -1.15 + Math.sin(time * 1.8 + Math.PI) * 0.03;
            rightLowerArm.rotation.z = 1 + Math.sin(time * 1.8 + Math.PI) * 0.03;
        }

        // Dita aperte (mani tese)
        const leftHand = humanoid.getNormalizedBoneNode("leftHand");
        const rightHand = humanoid.getNormalizedBoneNode("rightHand");
        if (leftHand) {
            leftHand.rotation.x = -0.2 + Math.sin(time * 2.0) * 0.05;
        }
        if (rightHand) {
            rightHand.rotation.x = -0.2 + Math.sin(time * 2.0 + Math.PI) * 0.05;
        }

        // Corpo leggermente inclinato in avanti
        const chest = humanoid.getNormalizedBoneNode("chest");
        if (chest) {
            chest.rotation.x = -0.1 + Math.sin(time * 0.8) * 0.02;
        }

        const spine = humanoid.getNormalizedBoneNode("spine");
        if (spine) {
            spine.rotation.x = -0.08;
        }
    }

    // ========== THINKING ANIMATION ==========
    updateThinkingAnimation(humanoid, time) {
        // Testa inclinata nel riflettere
        const head = humanoid.getNormalizedBoneNode("head");
        if (head) {
            head.rotation.y = -0.3 + Math.sin(time * 0.4) * 0.1;
            head.rotation.x = 0.25 + Math.cos(time * 0.3) * 0.05;
            head.rotation.z = Math.sin(time * 0.25) * 0.05;
        }

        const rightUpperArm = humanoid.getNormalizedBoneNode("rightUpperArm");
        const rightLowerArm = humanoid.getNormalizedBoneNode("rightLowerArm");

        if (this.customTexture != null) {
            this.customTexture.flipY = false; // flips the texture vertically
            const plane = new THREE.Mesh(
                new THREE.PlaneGeometry(0.15, 0.15),
                new THREE.MeshBasicMaterial({
                    map: this.customTexture,
                    side: THREE.DoubleSide
                })
            );
            this.addObjectToHand(plane);

            if (rightUpperArm) {
                rightUpperArm.rotation.z = 1.4 - Math.sin(time * 1.5) * 0.03;
                rightUpperArm.rotation.x = -0.5 + Math.sin(time * 1.2 + Math.PI) * 0.04;
            }

            if (rightLowerArm) {
                rightLowerArm.rotation.x = -1.15 + Math.sin(time * 1.8 + Math.PI) * 0.03;
                rightLowerArm.rotation.z = 1.7 + Math.sin(time * 1.8 + Math.PI) * 0.03;
            }
        }





        // Corpo leggermente curvato
        const chest = humanoid.getNormalizedBoneNode("chest");
        if (chest) {
            chest.rotation.x = -0.1 + Math.sin(time * 0.3) * 0.05;
            chest.rotation.z = Math.sin(time * 0.25) * 0.03;
        }

        // Sway minimale
        const hips = humanoid.getNormalizedBoneNode("hips");
        if (hips) {
            hips.position.x = Math.sin(time * 0.2) * 0.01;
        }
    }

    // ========== UPDATE CHARACTER ANIMATION MASTER ==========
    updateCharacterAnimation(humanoid) {
        if (!humanoid) return;

        if (this.useOfficialAnimationPlayer) {
            this.playOfficialAnimationState(this.currentAnimationState);
            return;
        }
    }

    // Helper per catturare lo stato dello scheletro
    captureSkeletonState(humanoid, state) {
        const bones = [
            "head",
            "neck",
            "chest",
            "spine",
            "hips",
            "leftShoulder",
            "rightShoulder",
            "leftUpperArm",
            "rightUpperArm",
            "leftLowerArm",
            "rightLowerArm",
            "leftHand",
            "rightHand",
            "leftEye",
            "rightEye",
        ];

        bones.forEach((boneName) => {
            const bone = humanoid.getNormalizedBoneNode(boneName);
            if (bone) {
                if (!state[boneName]) {
                    state[boneName] = {};
                }
                state[boneName].rotationX = bone.rotation.x;
                state[boneName].rotationY = bone.rotation.y;
                state[boneName].rotationZ = bone.rotation.z;
                state[boneName].positionX = bone.position.x;
                state[boneName].positionY = bone.position.y;
                state[boneName].positionZ = bone.position.z;
            }
        });

        return state;
    }

    // Helper per blendare due stati dello scheletro
    blendSkeletonStates(humanoid, fromState, toState, blend) {
        Object.keys(toState).forEach((boneName) => {
            const bone = humanoid.getNormalizedBoneNode(boneName);
            if (bone && fromState[boneName]) {
                // Blend rotazioni
                bone.rotation.x =
                    fromState[boneName].rotationX +
                    (toState[boneName].rotationX - fromState[boneName].rotationX) *
                    blend;
                bone.rotation.y =
                    fromState[boneName].rotationY +
                    (toState[boneName].rotationY - fromState[boneName].rotationY) *
                    blend;
                bone.rotation.z =
                    fromState[boneName].rotationZ +
                    (toState[boneName].rotationZ - fromState[boneName].rotationZ) *
                    blend;

                // Blend posizioni
                bone.position.x =
                    fromState[boneName].positionX +
                    (toState[boneName].positionX - fromState[boneName].positionX) *
                    blend;
                bone.position.y =
                    fromState[boneName].positionY +
                    (toState[boneName].positionY - fromState[boneName].positionY) *
                    blend;
                bone.position.z =
                    fromState[boneName].positionZ +
                    (toState[boneName].positionZ - fromState[boneName].positionZ) *
                    blend;
            }
        });
    }

    // Funzione per impostare posa iniziale naturale
    setNaturalPose() {
        if (!this.currentVrm || !this.currentVrm.humanoid) return;

        const humanoid = this.currentVrm.humanoid;

        // Braccia lungo i fianchi (non T-pose)
        const leftUpperArm = humanoid.getNormalizedBoneNode("leftUpperArm");
        const rightUpperArm = humanoid.getNormalizedBoneNode("rightUpperArm");
        const leftLowerArm = humanoid.getNormalizedBoneNode("leftLowerArm");
        const rightLowerArm = humanoid.getNormalizedBoneNode("rightLowerArm");

        if (leftUpperArm) {
            leftUpperArm.rotation.z = -1.2;   // abbassa da T
            leftUpperArm.rotation.x = 0.15;   // leggermente avanti
        }

        if (rightUpperArm) {
            rightUpperArm.rotation.z = 1.2;
            rightUpperArm.rotation.x = 0.15;
        }

        if (leftLowerArm) {
            leftLowerArm.rotation.x = -0.25;  // piega morbida
        }

        if (rightLowerArm) {
            rightLowerArm.rotation.x = -0.25;
        }


        // Postura rilassata
        const spine = humanoid.getNormalizedBoneNode("spine");
        if (spine) {
            spine.rotation.x = -0.05; // Leggermente inclinata avanti
        }

        const hips = humanoid.getNormalizedBoneNode("hips");
        if (hips) {
            hips.position.y = 0; // Abbassa leggermente
        }
        this.isInitialPoseSet = true;
    }

    addObjectToHand(object) {
        if (!this.currentVrm || !this.currentVrm.humanoid) return;
        // Clean up any existing hand object first to prevent orphaned scene nodes
        this.removeObjectFromHand();
        const rightHandRaw = this.currentVrm.humanoid.getRawBoneNode("rightHand");
        if (rightHandRaw) {
            this.handAnchor = new THREE.Group();
            rightHandRaw.add(this.handAnchor);

            // move anchor to palm area
            this.handAnchor.position.set(0, -0.03, 0.08);
            this.handAnchor.rotation.set(0, 0, 0);
            this.handObject = object;
            this.handAnchor.add(this.handObject);

            // orient object relative to palm
            object.rotation.x = -Math.PI / 2;
        }
    }

    removeObjectFromHand() {
        if (!this.currentVrm || !this.currentVrm.humanoid) return;
        if (!this.handAnchor) return;
        const rightHandRaw = this.currentVrm.humanoid.getRawBoneNode("rightHand");
        if (rightHandRaw) {
            // Dispose geometry and material to free GPU memory
            if (this.handObject) {
                if (this.handObject.geometry) this.handObject.geometry.dispose();
                if (this.handObject.material) this.handObject.material.dispose();
            }
            rightHandRaw.remove(this.handAnchor);
            this.handAnchor = null;
            this.handObject = null;
        }
    }

    doLipSync(text, audioPlayer) {
        if (!this.currentVrm || !this.currentVrm.expressionManager) return;

        // Viseme mapping for now italian testing, can be expanded for better accuracy
        const visemeMap = {
            a: "aa",
            e: "ih",
            i: "ih",
            o: "oh",
            u: "oh",
            m: "m",
            p: "pptbk",
            b: "pptbk",
            t: "tt",
            d: "tt",
            k: "pptbk",
            g: "pptbk",
            f: "ff",
            v: "ff",
            s: "ss",
            z: "ss",
            l: "ll",
            r: "rr",
            n: "nn",
        };

        // Estrai i visemi dal testo
        const visemes = [];
        for (let char of text.toLowerCase()) {
            const viseme = visemeMap[char];
            if (viseme) {
                visemes.push(viseme);
            }
        }

        if (visemes.length === 0) return;

        // Durata basata su: testo più lungo = più tempo per pronunciare
        const estimatedDuration = Math.max(
            text.length * 60,
            audioPlayer && audioPlayer.duration
                ? audioPlayer.duration * 1000
                : text.length * 60
        );
        const timePerViseme = estimatedDuration / visemes.length;

        let currentIndex = 0;
        let elapsed = 0;

        const lipSyncInterval = setInterval(() => {
            if (!this.currentVrm || !this.currentVrm.expressionManager) {
                clearInterval(lipSyncInterval);
                return;
            }

            if (elapsed >= estimatedDuration || currentIndex >= visemes.length) {
                clearInterval(lipSyncInterval);
                // Chiudi tutte le espressioni bocca
                this.currentVrm.expressionManager.setValue("aa", 0);
                this.currentVrm.expressionManager.setValue("ih", 0);
                this.currentVrm.expressionManager.setValue("oh", 0);
                this.currentVrm.expressionManager.setValue("m", 0);
                this.currentVrm.expressionManager.setValue("pptbk", 0);
                this.currentVrm.expressionManager.setValue("tt", 0);
                this.currentVrm.expressionManager.setValue("ff", 0);
                this.currentVrm.expressionManager.setValue("ss", 0);
                this.currentVrm.expressionManager.setValue("ll", 0);
                this.currentVrm.expressionManager.setValue("rr", 0);
                this.currentVrm.expressionManager.setValue("nn", 0);
                return;
            }

            // Ogni visema ha una durata proporzionale
            const progressInViseme = (elapsed % timePerViseme) / timePerViseme;
            const currentViseme =
                visemes[Math.floor(elapsed / timePerViseme) % visemes.length];

            // Animazione naturale: attacco, picco, decadimento
            let value;
            if (progressInViseme < 0.3) {
                // Attacco rapido
                value = progressInViseme / 0.3;
            } else if (progressInViseme < 0.7) {
                // Plateau
                value = 1.0;
            } else {
                // Decadimento graduale
                value = 1.0 - (progressInViseme - 0.7) / 0.3;
            }

            // Aggiungi legge vibrazione naturale
            value += Math.sin(elapsed / 50) * 0.05;
            value = Math.max(0, Math.min(1, value));

            // Resetta tutti i visemi
            this.currentVrm.expressionManager.setValue("aa", 0);
            this.currentVrm.expressionManager.setValue("ih", 0);
            this.currentVrm.expressionManager.setValue("oh", 0);
            this.currentVrm.expressionManager.setValue("m", 0);
            this.currentVrm.expressionManager.setValue("pptbk", 0);
            this.currentVrm.expressionManager.setValue("tt", 0);
            this.currentVrm.expressionManager.setValue("ff", 0);
            this.currentVrm.expressionManager.setValue("ss", 0);
            this.currentVrm.expressionManager.setValue("ll", 0);
            this.currentVrm.expressionManager.setValue("rr", 0);
            this.currentVrm.expressionManager.setValue("nn", 0);

            // Attiva il visema corrente
            if (currentViseme) {
                this.currentVrm.expressionManager.setValue(currentViseme, value);
            }

            elapsed += 16; // ~60fps
        }, 16);
    }

    animate() {
        requestAnimationFrame(() => this.animate());

        const deltaTime = this.clock.getDelta();
        this.idleTime += deltaTime;

        if (this.animationMixer) {
            this.animationMixer.update(deltaTime);
        }

        if (this.weightedAnimationPool) {
            this.weightedAnimationPool.update(deltaTime);
        }

        if (this.currentVrm) {
            // Imposta posa iniziale una volta
            if (!this.isInitialPoseSet && !this.useOfficialAnimationPlayer) {
                this.setNaturalPose();
            }

            // Aggiorna animazioni del personaggio PRIMA di vrm.update()
            // così i transform normalizzati vengono copiati ai raw bone nello stesso frame
            if (this.currentVrm.humanoid) {
                this.updateCharacterAnimation(this.currentVrm.humanoid);
            }

            this.currentVrm.update(deltaTime);
        }

        this.renderer.render(this.scene, this.camera);
    }
}
export default Avatar;