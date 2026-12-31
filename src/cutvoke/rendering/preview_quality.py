"""Render-only preview geometry; the editable project and export stay full size."""
import copy
from dataclasses import replace

from cutvoke.domain.controllers import ExpressionLane


MAX_DIMENSION = 1280
SUPPORTED_FX={'gblur','grayscale','chromatic','rgbsplit','invert','sepia','vintage',
              'posterize','mirror','vignette','chromakey','lut3d','curves','crop',
              'trail','hsl','colorbalance','mask','glow','vibrance','colorize','lens',
              'vflip','lightWeave','opticalField','shatter','fractalNoise','turbulentDisplace','waveWarp','vectorPath','trackedMask','cameraPlane','scene3d'}


def dimensions(sequence, maximum=MAX_DIMENSION):
    longest = max(sequence.width, sequence.height)
    if not maximum or maximum >= longest:
        return sequence.width, sequence.height
    # Floor to an even pixel count before multiplying by two. For integer
    # bounds this avoids a rounded scale turning an exact edge into cap - 2.
    def even_dimension(value):
        return max(2, 2 * int(value * maximum // (2 * longest)))
    return even_dimension(sequence.width), even_dimension(sequence.height)


def _scaled_position(lane, ratio):
    # Resolved paths and bindings only store their endpoints as keyframes.
    # Preserve the full curve for FFmpeg transforms and Python title layout.
    scaled = copy.copy(lane)
    scaled[:] = [replace(key, value=key.value * ratio) for key in lane]
    if isinstance(lane, ExpressionLane):
        scaled.formula = f"({lane.formula})*{ratio:.12g}"
        scaled.evaluator = lambda t: lane.evaluator(t) * ratio
    return scaled


def snapshot(project,maximum=MAX_DIMENSION):
    width,height=dimensions(project.sequence,maximum)
    if (width,height)==(project.sequence.width,project.sequence.height):
        return project,1.0
    # Compound clips can own a different coordinate space. Preserve their
    # established renderer until that space has its own proxy transform.
    if any(c.nested is not None for t in project.sequence.tracks for c in t.clips):
        return project,1.0
    if any(e.get('effectId','').startswith('cutvoke.fx.') and
           e['effectId'].rsplit('.',1)[-1] not in SUPPORTED_FX
           for t in project.sequence.tracks if t.visible for c in t.clips if not c.hidden
           for e in c.effects if e.get('enabled',True)):
        return project,1.0
    result=copy.deepcopy(project)
    seq=result.sequence
    sx,sy=width/seq.width,height/seq.height
    scale=min(sx,sy)
    seq.width,seq.height=width,height
    for track in seq.tracks:
        for clip in track.clips:
            for name,ratio in [('x',sx),('y',sy)]:
                lane = clip.keyframes.get(name)
                if lane:
                    clip.keyframes[name] = _scaled_position(lane, ratio)
                else:
                    clip.keyframes.pop(name,None)
            for effect in clip.effects:
                params=effect.setdefault('params',{})
                key=effect.get('effectId','').rsplit('.',1)[-1]
                if key=='transform':
                    position=params.get('position',{})
                    position['x']=position.get('x',0)*sx
                    position['y']=position.get('y',0)*sy
                    params['position']=position
                for name in ({'sigma'} if key=='gblur' else
                             {'offset'} if key in {'chromatic','rgbsplit'} else
                             {'pixels'} if key=='shake' else
                             {'gap'} if key=='shatter' else
                             {'amount'} if key=='turbulentDisplace' else
                             {'amplitude','wavelength'} if key=='waveWarp' else set()):
                    defaults={'sigma':5,'offset':4,'gap':3}
                    if name in params or name in defaults:
                        params[name]=params.get(name,defaults.get(name,0))*scale
                # Internal render hints are never written back to project JSON.
                if key in {'glow','shatter'}:
                    params['_previewScale']=scale
    return result,scale
