"""Routing lokal menggunakan topologi 81 ruas jalan DATA BARU.

Jaringan dipotong di semua persimpangan (unary_union) dalam EPSG:32749.
Awal dan akhir diproyeksikan ke ruas terdekat; akses off-road
selalu dilabeli sebagai garis lurus, bukan segmen jalan yang diverifikasi.
"""
from __future__ import annotations

import heapq
import json
import math
from functools import lru_cache
from pathlib import Path
from pyproj import Transformer

GRAPH_FILE=Path(__file__).resolve().parent.parent/'data'/'road_graph.json'
TO_METERS=Transformer.from_crs('EPSG:4326','EPSG:32749',always_xy=True)
TO_WGS84=Transformer.from_crs('EPSG:32749','EPSG:4326',always_xy=True)

@lru_cache(maxsize=1)
def graph_data():
    data=json.loads(GRAPH_FILE.read_text(encoding='utf-8'))
    adj=[[] for n in data['nodes']]
    for a,b,d in data['edges']:
        adj[a].append((b,d))
        adj[b].append((a,d))
    return data,adj


def nearest_on_network(x,y,nodes,edges):
    best=None
    for a,b,edge_len in edges:
        ax,ay=nodes[a][:2]; bx,by=nodes[b][:2]
        dx,dy=bx-ax,by-ay
        scale=dx*dx+dy*dy
        t=max(0.,min(1.,((x-ax)*dx+(y-ay)*dy)/scale)) if scale else 0.
        px,py=ax+t*dx, ay+t*dy
        diff=math.hypot(x-px,y-py)
        if best is None or diff<best[0]:
            best=(diff,a,b,edge_len,t,(px,py))
    return best


def route_on_road_network(start_lon,start_lat,end_lon,end_lat):
    data,base_adj=graph_data()
    nodes=data['nodes']
    if not nodes:return None
    sx,sy=TO_METERS.transform(start_lon,start_lat)
    ex,ey=TO_METERS.transform(end_lon,end_lat)
    start=nearest_on_network(sx,sy,nodes,data['edges'])
    end=nearest_on_network(ex,ey,nodes,data['edges'])
    # Sangat jauh dari jaringan jalan Desa Maduretno: tidak mengklaim rute jalan.
    if start[0]>1200 or end[0]>1200:return None
    adj=[list(items) for items in base_adj]
    st=len(nodes); en=st+1
    adj.extend([[],[]])
    xy=[n[:2] for n in nodes]+[start[-1],end[-1]]
    def link(i,j,d):
        adj[i].append((j,d));adj[j].append((i,d))
    for idx,match in [(st,start),(en,end)]:
        _,a,b,d,t,_=match
        link(idx,a,d*t)
        link(idx,b,d*(1-t))
    if tuple(sorted(start[1:3]))==tuple(sorted(end[1:3])):
        link(st,en,math.hypot(start[-1][0]-end[-1][0],start[-1][1]-end[-1][1]))
    dist={st:0};prev={};hq=[(0,st)]
    while hq:
        cost,current=heapq.heappop(hq)
        if cost>dist.get(current,float('inf')):continue
        if current==en:break
        for child,edge_cost in adj[current]:
            new=cost+edge_cost
            if new<dist.get(child,float('inf')):
                dist[child]=new;prev[child]=current
                heapq.heappush(hq,(new,child))
    if en not in dist:return None
    sequence=[en]
    while sequence[-1]!=st:
        sequence.append(prev[sequence[-1]])
    sequence.reverse()
    def geo(point):
        lon,lat=TO_WGS84.transform(point[0],point[1]);return [round(lon,8),round(lat,8)]
    start_point=geo(start[-1]);end_point=geo(end[-1])
    route=[geo(xy[k]) for k in sequence]
    # All coordinates GeoJSON [lon, lat].
    return {
        'distance_m':round(dist[en]+start[0]+end[0],2),
        'network_distance_m':round(dist[en],2),
        'start_access_m':round(start[0],2),'end_access_m':round(end[0],2),
        'route':{'type':'LineString','coordinates':route},
        'start_access':{'type':'LineString','coordinates':[[start_lon,start_lat],start_point]},
        'end_access':{'type':'LineString','coordinates':[end_point,[end_lon,end_lat]]},
    }
